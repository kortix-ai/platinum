// Platinum — control plane Postgres schema (Drizzle).
// Reference: BUILD.md §7.3.
//
// Auth schema (user / org / session / etc.) lives in src/auth/schema.ts and
// is owned by Better Auth. Everything that used to live here as `users`,
// `orgs`, `org_members`, `org_invites`, `user_sessions`, `password_resets`
// was migrated to bauth_* in migrations/bauth_cutover.sql.

import { pgTable, text, integer, bigint, bigserial, numeric, jsonb, timestamp, date, primaryKey, index, uniqueIndex, unique, boolean, check, customType, doublePrecision, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization, bauthUser } from '../auth/schema';

const bytea = customType<{ data: Uint8Array; driverData: Uint8Array }>({ dataType: () => 'bytea' });

// Operator-only operational observations. Never expose raw values via public
// routes or journals; a fixed-size digest avoids PostgreSQL text-index limits.
export const userAgents = pgTable('user_agents', {
  fingerprint: text('fingerprint').primaryKey(),
  rawUserAgent: text('raw_user_agent').notNull(),
  firstSeen: timestamp('first_seen', { withTimezone: true }).notNull(),
  lastSeen: timestamp('last_seen', { withTimezone: true }).notNull(),
  observationCount: bigint('observation_count', { mode: 'bigint' }).notNull(),
}, (t) => ({
  fingerprintCk: check('user_agents_fingerprint_ck', sql`${t.fingerprint} ~ '^[0-9a-f]{64}$'`),
  countCk: check('user_agents_count_ck', sql`${t.observationCount} > 0`),
  seenCk: check('user_agents_seen_ck', sql`${t.firstSeen} <= ${t.lastSeen}`),
}));

export const apiKeys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Attribution: which user minted this key. Null = system-issued.
  userId: text('user_id').references(() => bauthUser.id, { onDelete: 'set null' }),
  prefix: text('prefix').notNull().unique(),
  hash: text('hash').notNull(),
  scopes: jsonb('scopes').notNull().$type<string[]>(),
  name: text('name'),
  // Host binding for machine credentials, set at mint time by
  // /internal/hosts/register. NULL for every ordinary org key.
  //
  // This used to be derived in authenticate() by regexing `name` for
  // `^host:(.+)$`. `name` is a free-text, user-writable label with no format
  // constraint, so the identity that hostSelfGuard pins a host key to was
  // whatever string happened to sit in a mutable display field — one UPDATE
  // (or one `name` chosen at mint time) away from a host key claiming to be a
  // different host. A dedicated column makes the binding structural: it is
  // written exactly once, by the register handler, and nothing renames it.
  //
  // Expand-only rollout: nullable, backfilled from the old name shape by the
  // migration, and authenticate() still falls back to the regex for any row
  // that predates the backfill. No FK to hosts.id on purpose — a host row can
  // be deleted while its key is still on disk on the box, and we want that key
  // to keep resolving to a host id (so the confinement checks still bind it)
  // rather than blocking the delete or nulling the binding out.
  hostId: text('host_id'),
  // Structural binding for a regional cache-node credential. Cache nodes are
  // deliberately NOT rows in `hosts`: they cannot run sandboxes and must
  // never become scheduler candidates. A cache credential therefore has its
  // own binding and role instead of borrowing `host_id`/`host:*`.
  cacheNodeId: text('cache_node_id'),
  // legacy: dropped in a later contract migration
  storageNodeId: text('storage_node_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // Optional expiry — NULL means never expires. Enforced in authenticate().
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  // Delegated sandbox keys (POST /v1/sandboxes/:id/keys, sandboxKeys.ts): the
  // sandbox the key is confined to, and the key that minted it (null when a
  // session or ADMIN_TOKEN did). Revoking a key revokes every key whose
  // parent_key_id chain leads to it. Both null for every ordinary key.
  sandboxId: text('sandbox_id'),
  parentKeyId: text('parent_key_id'),
  // Keys minted by POST /v1/auth/oidc/exchange: the trust that admitted the CI
  // token (oidc_trusts.id). Short-lived, with their own per-org cap, and never
  // able to manage trusts or mint further keys (oidc/service.ts). Null for
  // every other key.
  oidcTrustId: text('oidc_trust_id'),
}, (t) => ({
  // Bootstrap-register + /vsock-cert ask "does this host already hold a live
  // minted credential?" on a cold path. Partial: only host keys are ever
  // looked up this way, and they are a rounding error of the table.
  hostIdIdx: index('api_keys_host_id_idx').on(t.hostId).where(sql`${t.hostId} is not null`),
  cacheNodeIdIdx: index('api_keys_cache_node_id_idx').on(t.cacheNodeId).where(sql`${t.cacheNodeId} is not null`),
  storageNodeIdIdx: index('api_keys_storage_node_id_idx').on(t.storageNodeId).where(sql`${t.storageNodeId} is not null`),
  // Revoking a deleted trust's keys and counting an org's live OIDC keys.
  oidcTrustIdIdx: index('api_keys_oidc_trust_id_idx').on(t.oidcTrustId).where(sql`${t.oidcTrustId} is not null`),
  // AT MOST ONE machine binding, expressed as a count rather than as pairwise
  // NOTs. The pairwise form was already the whole constraint with two columns;
  // with three it would need three clauses, and a fourth binding would need
  // six. Counting scales and reads as the invariant itself: a credential
  // belongs to one machine, or to none (every ordinary org key).
  //
  // authenticate() enforces the same rule independently (a row carrying two
  // bindings authenticates as nobody), because a CHECK added by an expand-only
  // migration cannot retroactively describe rows written before it existed.
  machineBindingCk: check('api_keys_one_machine_binding_ck',
    sql`(${t.hostId} is not null)::int + (${t.cacheNodeId} is not null)::int + (${t.storageNodeId} is not null)::int <= 1`),
}));

// One-time bootstrap tokens minted by a super-admin to authorise a new
// host's first `POST /internal/hosts/register` call. Without this, every
// new host had to be hand-configured with ADMIN_TOKEN in its systemd unit
// — so adding capacity meant SSHing the box and editing a service file.
// Tokens are single-use, short-lived (1h default), sha256-hashed at rest.
// Plaintext is returned exactly once at mint time.
export const hostBootstrapTokens = pgTable('host_bootstrap_tokens', {
  id:            text('id').primaryKey(),
  tokenHash:     text('token_hash').notNull().unique('host_bootstrap_tokens_token_hash_key'),
  label:         text('label'),           // operator-supplied name e.g. "us-east-1 expansion"
  region:        text('region'),          // hint baked into the install command
  // Placement pool the host joins at its first register (src/hostPools.ts).
  // NULL = 'general'. Admin-minted, so the pool is never host-asserted.
  pool:          text('pool'),
  createdBy:     text('created_by').notNull(),  // user_id or 'admin-token'
  expiresAt:     timestamp('expires_at',  { withTimezone: true }).notNull(),
  usedAt:        timestamp('used_at',     { withTimezone: true }),
  usedByHostId:  text('used_by_host_id'),
  createdAt:     timestamp('created_at',  { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // Reaper scans unused, not-yet-expired tokens. Back-ported from prod
  // (migrations/*.sql); kept here so schema.ts stays the source of truth.
  unusedIdx: index('host_bootstrap_tokens_unused_idx').on(t.expiresAt).where(sql`${t.usedAt} is null`),
}));

// Storage-only L2 cache nodes. This table has no relationship to `hosts` on
// purpose: nothing that queries hosts for placement can accidentally schedule
// a sandbox on a cache box. S3 remains authoritative; these rows describe only
// disposable regional cache capacity.
export const cacheNodes = pgTable('cache_nodes', {
  id:             text('id').primaryKey(),
  label:          text('label').notNull(),
  region:         text('region').notNull(),
  endpoint:       text('endpoint').notNull(),
  state:          text('state').notNull().default('registering'), // registering | ready | draining | disabled
  capacityBytes:  bigint('capacity_bytes', { mode: 'number' }).notNull(),
  usedBytes:      bigint('used_bytes', { mode: 'number' }).notNull().default(0),
  // The cache generation this node is vouched for, issued on every heartbeat.
  //
  // It is the ONLY mechanism that makes a JuiceFS metadata restore safe: a
  // restore regresses the slice counter, so the same object key can afterwards
  // hold different bytes, and any change to this number retires the node's
  // whole cache at once. The agent refuses to serve anything from cache while
  // it is unknown, which is what a control plane that cannot name a generation
  // must look like.
  //
  // Per node, not per fleet, so one node can be retired without cold-starting
  // every other one. Starts at 1: 0 is the agent's reserved "unknown".
  cacheGeneration: bigint('cache_generation', { mode: 'number' }).notNull().default(1),
  weight:         integer('weight').notNull().default(100),
  lastHeartbeat:  timestamp('last_heartbeat', { withTimezone: true }),
  agentVersion:   text('agent_version'),
  metadata:       jsonb('metadata').$type<Record<string, unknown>>().notNull().default({}),
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:      timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  regionStateIdx: index('cache_nodes_region_state_idx').on(t.region, t.state),
  endpointUq: uniqueIndex('cache_nodes_endpoint_key').on(t.endpoint),
  capacityCk: check('cache_nodes_capacity_range_ck', sql`${t.capacityBytes} between 1 and 32000000000000`),
  usedCk: check('cache_nodes_used_nonnegative_ck', sql`${t.usedBytes} >= 0`),
  usedCapacityCk: check('cache_nodes_used_within_capacity_ck', sql`${t.usedBytes} <= ${t.capacityBytes}`),
  weightCk: check('cache_nodes_weight_range_ck', sql`${t.weight} between 1 and 10000`),
  stateCk: check('cache_nodes_state_ck', sql`${t.state} in ('registering','ready','draining','disabled')`),
}));

// What one L2 cache node holds: its latest content profile (age, idle and hit
// distributions, never-read and wasted-eviction counters) and a sample of its
// objects. `prev_profile` is the profile before it, so rates come from two
// readings the node itself took. `dead` is filled by the CAS sweep, which
// checks the sample against its own live chunk set; `l1` collects, per compute
// host, which sampled objects that host already holds locally. Both are about
// the sample as of `sampled_at` and `l1` is reset whenever it is replaced.
export const cacheNodeInsight = pgTable('cache_node_insight', {
  nodeId:        text('node_id').primaryKey().references(() => cacheNodes.id, { onDelete: 'cascade' }),
  sampledAt:     timestamp('sampled_at', { withTimezone: true }).notNull(),
  profile:       jsonb('profile').$type<Record<string, unknown>>().notNull(),
  prevProfile:   jsonb('prev_profile').$type<Record<string, unknown>>(),
  sample:        jsonb('sample').$type<unknown[]>().notNull(),
  l1:            jsonb('l1').$type<Record<string, unknown>>().notNull().default({}),
  dead:          jsonb('dead').$type<Record<string, unknown>>(),
  deadCheckedAt: timestamp('dead_checked_at', { withTimezone: true }),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// One-time cache enrollment credentials. The CP pre-allocates node identity
// and configuration before returning the plaintext `ctok_…` once. Only its
// SHA-256 hash is persisted. Registration atomically consumes the token and
// replaces it with a node-scoped `pt_live_…` credential.
//
// endpoint/capacityBytes are nullable: DISCOVERY-mode minting (the normal
// admin panel flow) defers both to plan approval, an audited action taken
// only once the box has reported its real disks/NICs — see cacheNodes.ts's
// POST .../plan. A token minted in legacy (both-supplied) mode still fills
// them in at mint time and behaves exactly as before.
// Where a template's bytes are RESIDENT, per public region.
//
// A template is built once, in one region, into that region's bucket
// (templates.manifest_s3_bucket). A host materializes only from its own
// region's bucket (one S3 client, one credential set — a US host never holds
// EU keys). So before a sandbox can be placed in another region, the template's
// manifest and chunks must have been copied into that region's bucket, and this
// table is the record that says so. The create path refuses placement into a
// region where the template is not `ready` here, instead of placing a sandbox
// that will fail at materialize (templateResidency.ts). Rows are written only
// by the replicate job; the home region needs no row.
export const templateRegions = pgTable('template_regions', {
  templateId:   text('template_id').notNull().references(() => templates.id, { onDelete: 'cascade' }),
  region:       text('region').notNull(),               // public region key (regions.ts)
  bucket:       text('bucket').notNull(),               // the bucket the copy lives in
  manifestKey:  text('manifest_key').notNull(),         // same key as the home copy (CAS keyspace is global)
  state:        text('state').notNull(),                // replicating | ready | failed
  chunksTotal:  integer('chunks_total'),
  chunksCopied: integer('chunks_copied'),
  bytesCopied:  bigint('bytes_copied', { mode: 'number' }),
  error:        text('error'),
  startedAt:    timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt:    timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ columns: [t.templateId, t.region] }),
  byRegionState: index('template_regions_region_state_idx').on(t.region, t.state),
}));

export const cacheNodeBootstrapTokens = pgTable('cache_node_bootstrap_tokens', {
  id:                text('id').primaryKey(),
  tokenHash:         text('token_hash').notNull().unique('cache_node_bootstrap_tokens_token_hash_key'),
  // Not unique: a disabled node may be deliberately re-enrolled by an
  // operator after all of its old node credentials have been revoked. Only
  // one UNUSED token is allowed by the route; used rows remain as history.
  nodeId:            text('node_id').notNull(),
  label:             text('label').notNull(),
  region:            text('region').notNull(),
  endpoint:          text('endpoint'),
  capacityBytes:     bigint('capacity_bytes', { mode: 'number' }),
  weight:            integer('weight').notNull().default(100),
  createdBy:         text('created_by').notNull(),
  expiresAt:         timestamp('expires_at', { withTimezone: true }).notNull(),
  usedAt:            timestamp('used_at', { withTimezone: true }),
  usedByCacheNodeId: text('used_by_cache_node_id'),
  // Disk/NIC/filesystem inventory the box reported after running the
  // installer, read-only probing only (lsblk/ip -j/findmnt style — the
  // `filesystems` array is how "use existing storage" directory-mode plans
  // get checked against real free space). Free-form jsonb because the shape
  // is a UI/plan concern, not a database invariant; validated on the way in
  // by the strict zod schema on the internal inventory route, not here.
  inventory:            jsonb('inventory').$type<Record<string, unknown>>(),
  inventoryReportedAt:  timestamp('inventory_reported_at', { withTimezone: true }),
  // TCP peer address of the inventory POST, not a client-asserted field. The
  // admin panel surfaces it next to the reported NICs; a forged inventory
  // body is an admin-steering channel and this is the one part of it the box
  // cannot lie about, so plan approval's endpoint check is allowed to trust
  // it exactly where it can't trust the body.
  inventorySourceIp:    text('inventory_source_ip'),
  // Free-text install-progress breadcrumbs the box posts as it works through
  // the stage list (see cacheNodes.ts). High-frequency machine channel —
  // exempted from per-write audit the same way host heartbeats are.
  installStage:         text('install_stage'),
  installStageAt:       timestamp('install_stage_at', { withTimezone: true }),
  installFailed:         boolean('install_failed').notNull().default(false),
  // The admin-approved topology + disk plan, written atomically with
  // endpoint/capacityBytes by POST .../plan. NULL means "awaiting a human at
  // the admin panel"; once set it is single-use (the approval route refuses a
  // second write) and is the only thing the box's oneshot is allowed to act
  // on for the destructive mkfs step — see the contract's disk-preparation
  // guards. jsonb because its shape (device by-id/serial/wwn/size/model,
  // filesystem label — or, for "use existing storage" plans, a target_kind
  // of 'directory' plus a mount + data_root instead of any device field)
  // belongs to the install-script/agent-binary contract, not to a query this
  // table needs to run. No column per target_kind: it's a discriminated
  // union validated by PlanBody in cacheNodes.ts on the way in, not here.
  plan:              jsonb('plan').$type<Record<string, unknown>>(),
  planApprovedAt:    timestamp('plan_approved_at', { withTimezone: true }),
  planApprovedBy:    text('plan_approved_by'),
  createdAt:         timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  unusedIdx: index('cache_node_bootstrap_tokens_unused_idx').on(t.expiresAt).where(sql`${t.usedAt} is null`),
  nodeIdx: index('cache_node_bootstrap_tokens_node_id_idx').on(t.nodeId),
  capacityCk: check('cache_node_bootstrap_capacity_range_ck', sql`${t.capacityBytes} between 1 and 32000000000000`),
  weightCk: check('cache_node_bootstrap_weight_range_ck', sql`${t.weight} between 1 and 10000`),
}));

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  region: text('region').notNull(),
  zone: text('zone').notNull(),
  publicIp: text('public_ip').notNull(),
  internalIp: text('internal_ip'),
  state: text('state').notNull(), // HOST_STATES in hostState.ts: installing | verifying | ready | draining | quarantined | lost | gone
  cpuTotal: integer('cpu_total').notNull(),
  ramTotalMb: integer('ram_total_mb').notNull(),
  diskTotalGb: integer('disk_total_gb').notNull(),
  cpuAllocated: integer('cpu_allocated').notNull().default(0),
  ramAllocatedMb: integer('ram_allocated_mb').notNull().default(0),
  diskAllocatedGb: integer('disk_allocated_gb').notNull().default(0),
  // Observed data-disk state, replaced from every heartbeat. disk_allocated_gb
  // is what the SCHEDULER handed out; these two are what the filesystem
  // actually reports, which is the only number Local Volume admission can
  // safely reserve against. NULL = an agent too old to report it, and
  // admission fails closed for that host rather than guessing.
  dataDiskFreeGb: integer('data_disk_free_gb'),
  dataDiskTotalGb: integer('data_disk_total_gb'),
  dataDiskReportedAt: timestamp('data_disk_reported_at', { withTimezone: true }),
  lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }).notNull(),
  agentVersion: text('agent_version'),
  metadata: jsonb('metadata').$type<{ dataRoot?: string; gpuTotal?: number; agentInstanceId?: string; agentInstanceRegisteredAt?: string }>().default({}),
  gpuTotal: integer('gpu_total').notNull().default(0),
  gpuAllocated: integer('gpu_allocated').notNull().default(0),
  // Provider provenance — populated by host-agent at /register time from its
  // PROVIDER, PROVIDER_INSTANCE_ID, PROVIDER_REGION env vars (set by the
  // unified host-install.sh). Empty for legacy hosts registered before the
  // provider abstraction landed. cloud_providers.id links back to the row
  // that holds the encrypted creds we'd use to terminate / reboot the box.
  provider:           text('provider').notNull().default(''),
  providerInstanceId: text('provider_instance_id').notNull().default(''),
  providerRegion:     text('provider_region').notNull().default(''),
  providerId:         text('provider_id').references(() => cloudProviders.id, { onDelete: 'set null' }),
  // Cost tracking. Per-hour list price in USD cents (1¢ resolution is fine
  // for hosts costing $0.10–$50/h). Recorded at provision time from the
  // provider's pricing table (see infra/scripts/providers/*.sh `--print-price`)
  // so the billing sampler can attribute spend to a real source of truth
  // without scraping the cloud API every minute. 0 = unknown / on-prem.
  pricePerHourCents:  integer('price_per_hour_cents').notNull().default(0),
  // Lifetime cumulative cost (USD cents) — updated each minute by the
  // billing sampler: cents += (uptime_seconds / 3600) * pricePerHourCents.
  // Lets `/v1/admin/spend` answer "what did this fleet cost since
  // first registration?" without joining heartbeats.
  lifetimeCostCents:  integer('lifetime_cost_cents').notNull().default(0),
  // SKU label as the provider returned it ("g4dn.metal", "L4-1-24G", "GEX44").
  // Pure metadata; the price column is the source of truth for billing.
  providerSku:        text('provider_sku').notNull().default(''),
  // Snapshot-compatibility family. CH /restore requires the destination's
  // CPUID to be a bitwise-subset of the source's; mixing vendors (Intel ↔
  // AMD) or distant SKU generations always fails at first VCPU init with
  // a CpuidCheckCompatibility error (observed 2026-05-28 on waw-3
  // Haswell → pt-h1 Epyc). Family is the host-agent-computed string
  // that hashes "vendor + cpu-model-class + region" into a stable group
  // such that any two hosts with the same family are guaranteed to
  // satisfy the subset test, and the CP refuses cross-family migrations
  // up front instead of letting the host-agent surface CH's cryptic
  // error after a 130-second S3 fetch. Empty string for hosts that
  // registered before this column existed — those keep the legacy
  // single-host-pin behaviour.
  family: text('family').notNull().default(''),
  // Placement pool (src/hostPools.ts). 'general' is the shared fleet every
  // sandbox may land on; ANY other value is a DEDICATED pool that only a
  // create naming it (`pool: 'fast'`) is placed into. CP-authoritative and a
  // dedicated column, never `metadata`: the heartbeat rewrites metadata from a
  // host-asserted payload every 5 s, and a pool is a placement POLICY an
  // operator decides — set from the bootstrap token at first register, or by
  // PATCH /v1/admin/hosts/:id/pool. Never written by /register or heartbeat.
  pool: text('pool').notNull().default('general'),
  // The guest kernel this host boots VMs with — the version its staged
  // _kernel/vmlinux reports, e.g. "6.8.0-100-generic". Templates bake that
  // kernel's modules into the rootfs, so a template only boots on a host with
  // the same guest kernel (templates.guest_kernel). Written from every register
  // and heartbeat and REPLACED, never merged: a host that re-stages its kernel
  // has to stop matching the old one within a beat. NULL = an agent too old to
  // report it, which placement treats as compatible (rollout safety).
  guestKernel: text('guest_kernel'),
  // CP-computed reachability of THIS host's vsock-rpc proxy (CP->host:18048,
  // the path exec/files use). Written ONLY by the hostHealth probe — a
  // dedicated column, not metadata, because the heartbeat full-replaces
  // metadata every 5s and would clobber it. NULL = not yet probed (treated as
  // reachable; heartbeat still gates liveness). The scheduler excludes hosts
  // where this is false, so a network-partitioned-but-heartbeating host stops
  // receiving sandboxes.
  proxyReachable: boolean('proxy_reachable'),
  proxyCheckedAt: timestamp('proxy_checked_at', { withTimezone: true }),
  // hosts.proxy_via (text, NULL | 'public') is a hand migration,
  // apps/api/migrations/2026-11-23-hosts-proxy-via.sql, read and written only by
  // raw SQL (hostHealth, invmAgent, sandboxGetOpening): see that file for why.
  // ── Sealed secret delivery (design v2 §2) ────────────────────────────
  // The host's X25519 recipient identity for sealed credential bundles.
  // DEDICATED COLUMNS, never `hosts.metadata`: that jsonb is written by the
  // heartbeat every 5s from a host-asserted payload, so a malformed (or
  // hostile) heartbeat could clobber or forge the key the CP encrypts
  // credentials to. These columns are written ONLY by
  // POST /internal/hosts/:hostId/sealing-key, which verifies a signature over
  // the advertisement with the host's pinned vsock TLS key.
  //
  // base64 of exactly 32 bytes. NULL until the host advertises one.
  sealingPubkey: text('sealing_pubkey'),
  // sha256(pub), hex. A routing hint carried in the bundle header so a host
  // mid-rotation can pick the right private key. Deliberately NOT bound into
  // the bundle AAD: it is a pure function of the pubkey, which IS bound.
  sealingKid: text('sealing_kid'),
  // none | trusted. 'none' is the pre-advertisement state and the only value
  // a host that has never posted a sealing key can have; the lease endpoint
  // requires 'trusted' AND that any soak has passed (see sealingSoakUntil).
  sealingState: text('sealing_state').notNull().default('none'),
  // When the CURRENT pubkey was first accepted. A pure FACT about trust, and
  // deliberately NOT the soak clock: the lease gate reads sealingSoakUntil, so
  // this column is never backdated to buy a host an earlier lease and it always
  // answers "since when has this key been the one we seal to" honestly.
  // Re-advertising the SAME pubkey does not touch it (an agent restart must not
  // cost the fleet a credential outage); a CHANGED pubkey resets it to now.
  sealingTrustedAt: timestamp('sealing_trusted_at', { withTimezone: true }),
  // When the current key's trust soak ENDS, or NULL when there is no soak to
  // serve. The lease gate refuses (423) only while this is in the future.
  //
  // NULL on a host's FIRST key, and that is the whole point of the column. The
  // soak exists to give a human time to react to a key CHANGE — a rotation is
  // either deliberate or the first symptom of a stolen vsock TLS key — and on a
  // first key there is no prior key to protect and no alert to beat, so a soak
  // there buys nothing and makes every freshly installed host unable to serve
  // credentials for 15 minutes. A ROTATION sets it to now + SEALING_SOAK_MS.
  //
  // Explicit rather than inferred from sealingTrustedAt because "is this host
  // quarantined" and "when did we start trusting this key" are two different
  // facts, and the only way to express the first with the second is to lie
  // about the second.
  sealingSoakUntil: timestamp('sealing_soak_until', { withTimezone: true }),
  // Strictly-monotonic anti-replay counter, signed into the advertisement
  // tuple. A recorded {pub, sig} pair is otherwise a forever-valid
  // authorization, and alternating two valid advertisements would let anyone
  // who ever saw them force an endless 900s quarantine (a pure DoS).
  sealingSeq: bigint('sealing_seq', { mode: 'number' }).notNull().default(0),
  // Org-secret DELIVERY capability: the wire version the agent reports it
  // implements AND has running (`secretsV` on /register and on every
  // heartbeat), recorded by the CP. 0 = this host cannot carry a credential —
  // either its binary predates the datapath, or the datapath refused to start
  // (boot hardening, no sealing identity).
  //
  // Read by every gate that decides whether a credential-bearing sandbox may
  // live here: placement, bind, and the lease itself (orgSecrets/lease.ts,
  // hostSupportsSecrets). netPolicyV cannot answer that question — a transform
  // rule is a v2 network-policy feature, so EVERY host in the fleet already
  // satisfies netPolicyV >= 2, including one with no substitution layer at all,
  // which would apply the rule, report success, and put the literal
  // `pt_secret_…` placeholder on the tenant's outbound request.
  //
  // A COLUMN and not a `metadata` key, unlike netPolicyV, because this value
  // has to be able to FALL. An agent rolled back to a binary without the
  // datapath sends nothing, and both ways metadata is written (jsonb || on
  // register, read-modify-write on heartbeat) merge upward — the stale key
  // would survive and keep the fleet placing credentials on it. Written on
  // every register and every heartbeat, absent ⇒ 0, so a rollback is visible
  // within one beat.
  //
  // Host-ASSERTED, and that is not a hole: this is a compatibility signal, not
  // a trust boundary. A host lying `secretsV: 1` gains nothing it does not
  // already have — it is authenticated by its own credential and is already the
  // machine those sandboxes' bundles are sealed to. What decides whether a host
  // may hold a credential at all is the sealing key and its trust soak.
  secretPolicyV: integer('secret_policy_v').notNull().default(0),
  // CAS quarantine READER capability: the wire version of chunks-trash/ this
  // agent knows to fall back to when a chunk is missing from chunks/. 0 = this
  // host's materializer looks only in the live namespace.
  //
  // Read by the S3 chunk sweep before it moves anything (casGC.ts,
  // fleetCanReadQuarantine). The sweep's whole safety claim is that a
  // misjudged chunk is recoverable because a reader finds it in the
  // quarantine; on a host without the fallback that claim is simply false, and
  // the sweep must not run ahead of the rollout that makes it true.
  //
  // A column, and one that must be able to FALL, for the same reason
  // secret_policy_v is: a host rolled back to an older agent sends nothing, and
  // both ways metadata is written merge upward, so a metadata key would keep
  // asserting a reader that is no longer there. Absent ⇒ 0, every register and
  // every heartbeat.
  casTrashV: integer('cas_trash_v').notNull().default(0),
  // Unarchive-reader capability — see UnarchiveRefsWireVersion in the
  // host-agent. >=1 means this host's sandbox.unarchive can rebuild a jail
  // directory from snap_refs over the CAS and no longer needs
  // archive/<id>.tar.zst.
  //
  // What reads it is the tarball reaper, and a tarball is the ONLY copy of an
  // archived sandbox: the bucket has no lifecycle rule and versioning was never
  // enabled. So this must be able to FALL exactly like cas_trash_v — an agent
  // rolled back to a binary that only knows `tar -xf` would otherwise keep a
  // stale 1 on its row while the reaper deleted the last copy of a sandbox it
  // can no longer restore. A column, from the beat itself, absent => 0.
  unarchiveRefsV: integer('unarchive_refs_v').notNull().default(0),
  // Regional L2 cache canary switch: does THIS host's heartbeat get real
  // endpoints, or an empty topology? A DEDICATED COLUMN, never a
  // `hosts.metadata` key, for the same reason proxyReachable (above) and
  // casTrashV are: the heartbeat handler read-modify-writes metadata from a
  // host-asserted payload every 5s (hosts.ts ~1079-1099), and that merge is
  // upward-only — a host that happened to echo back a stale `regionalCache`
  // key (or a hostile one that asserted it outright) would silently
  // re-enable a node the CP had just turned off. This bit is
  // CP-authoritative: it is set only by the admin toggle routes below, never
  // derived from anything the host sends, so the heartbeat can gate on it
  // without ever reading it back out of the thing it's protecting against.
  regionalCacheEnabled: boolean('regional_cache_enabled').notNull().default(false),
  // Volumes v1 data-plane capability: 1 = this agent runs vold mounts and the
  // volume gateway. Same discipline as casTrashV: a column written from every
  // beat, absent => 0, so a rollback drops the capability within one beat.
  volV: integer('vol_v').notNull().default(0),
  // sha256 of the host's volume object-store identity (endpoint|region|bucket|
  // prefix). Mounts and gateways only land where it equals the volume's
  // storage_config_fingerprint.
  volConfigFingerprint: text('vol_config_fingerprint'),
  volL1Bytes: bigint('vol_l1_bytes', { mode: 'number' }),
  // The L1 block cache's limit and the bytes in read/write mount overlays,
  // from every beat (NULL = an agent that does not report them). Placement
  // counts both as committed disk (scheduler.ts diskOverProvisionGate): the
  // cache may still grow to its limit, and overlays grow while S3 is away.
  volL1MaxBytes: bigint('vol_l1_max_bytes', { mode: 'number' }),
  volOverlayBytes: bigint('vol_overlay_bytes', { mode: 'number' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  stateIdx: index('hosts_state_idx').on(t.state, t.region),
  providerIdx: index('hosts_provider_idx').on(t.provider, t.providerInstanceId),
  // Family is the scheduling-and-migration anchor: "give me other hosts
  // I can move sandboxes to from this one." Indexed because the auto-
  // migrate scheduler runs this lookup on every /resume that needs to
  // re-home a sandbox away from a saturated source.
  familyIdx: index('hosts_family_idx').on(t.family, t.state),
}));

// Provider credentials, stored encrypted at rest (AES-256-GCM via apps/api/src/secrets.ts).
// One row per (provider, account/label) pair. We do NOT keep plaintext anywhere
// — the secrets_enc field is decrypted only inside CP and only at provision time,
// then passed to the provider script via env vars within a single process scope.
//
// `kind` is the discriminator the provision dispatcher uses to pick which script:
//   aws       → infra/scripts/providers/aws.sh
//   scaleway  → infra/scripts/providers/scaleway.sh
//   hetzner   → infra/scripts/providers/hetzner.sh
//
// Plaintext shape per kind (encrypted into secrets_enc):
//   aws      → {accessKeyId, secretAccessKey, region}
//   scaleway → {accessKey, secretKey, projectId, orgId}
//   hetzner  → {apiToken}            -- robot API uses Basic Auth: stored as token
export const cloudProviders = pgTable('cloud_providers', {
  id:          text('id').primaryKey(),
  kind:        text('kind').notNull(),
  name:        text('name').notNull(),
  defaultRegion: text('default_region'),
  // {nonce, ciphertext} base64-encoded; decrypted via secrets.ts decrypt()
  secretsEnc:  jsonb('secrets_enc').$type<{ n: string; c: string }>().notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  createdBy:   text('created_by'),
}, (t) => ({
  kindNameIdx: index('cloud_providers_kind_name_idx').on(t.kind, t.name),
}));

export const templates = pgTable('templates', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => bauthOrganization.id), // null = global
  name: text('name').notNull(),
  version: text('version').notNull(),
  // Region pin: null = anywhere; otherwise templates can only be built / used
  // from sandboxes scheduled to a host in that region. The on-disk rootfs
  // lives only on hosts in the home region; cross-region use would need
  // S3-backed image distribution (not v1).
  region: text('region'),
  kernelPath: text('kernel_path').notNull(),    // path on host filesystem (v1)
  rootfsPath: text('rootfs_path').notNull(),
  defaultCpu: integer('default_cpu').notNull(),
  defaultRamMb: integer('default_ram_mb').notNull(),
  defaultDiskGb: integer('default_disk_gb').notNull(),
  state: text('state').notNull(), // building | ready | failed | deprecated
  // Content hash of rootfsPath (sha256). Auto-computed on register if absent.
  // Lets callers verify a template is byte-identical to what they expect — and
  // gives us a stable "image identity" that survives renames or `version` bumps.
  contentHash: text('content_hash'),
  image: text('image'),
  entrypoint: text('entrypoint'),
  // Optional readiness probe baked into the template — e.g. "curl -fsS localhost:8000/health".
  // /sbin/pt-app waits for this command to exit 0 before invm-agent reports the sandbox
  // ready. Lets users skip wait-for-app-startup in their client code (E2B's setStartCmd
  // + readyCmd parity).
  readyCmd: text('ready_cmd'),
  buildLogs: text('build_logs'),
  // Build-progress heartbeat (2026-07-22). A heavy kortix image builds for
  // 30-46 min and, until logs streamed, the panel showed "waiting for the first
  // output" the whole time — a slow-but-healthy build was indistinguishable from
  // a wedged one. The host now POSTs build output incrementally; each chunk stamps
  // buildLastOutputAt (so the UI can show "last output 3s ago" = alive vs "no
  // output for 4m" = investigate) and derives a coarse buildPhase from the log
  // keywords (pulling / apt / pip / npm / baking rootfs / boot-testing). Both are
  // NULL until the first chunk arrives and are cleared implicitly once the build
  // leaves 'building' (the UI only reads them while building).
  buildLastOutputAt: timestamp('build_last_output_at', { withTimezone: true }),
  // Build LIVENESS heartbeat, distinct from build_last_output_at (PROGRESS).
  // Stamped on EVERY /build-logs POST from a lifecycle-heartbeat-capable agent —
  // including the bare "still alive, no new output" heartbeat the outer build
  // supervisor emits. build_last_output_at, by contrast, only advances on
  // DEFENSIBLE progress (real output, cpu/io movement, or a legitimate paused-
  // for-boot freeze). The stall-detector (reconcileStalledTemplateBuilds) reads
  // both: PROGRESS stale + LIVENESS fresh = a wedged child on a live host (kill);
  // it NEVER equates a bare liveness heartbeat with progress, which is what stops
  // a chatty log goroutine from masking a wedged build. Non-null ALSO serves as
  // the agent-capability signal that gates stall ENFORCEMENT (older agents that
  // predate this never populate it, so they're structurally exempt during
  // rollout). NULL until the first heartbeat; only read while state='building'.
  buildLastHeartbeatAt: timestamp('build_last_heartbeat_at', { withTimezone: true }),
  buildPhase:        text('build_phase'),
  // Declarative build spec (steps[]) if this template was produced via /from-spec.
  // Stored so we can rebuild deterministically + show the recipe in the panel.
  buildSpec: jsonb('build_spec').$type<unknown>(),
  // Host pin for the on-disk rootfs (legacy path: no cross-host replication).
  // When set, sandboxes created from this template MUST schedule onto this
  // host. Null for admin templates that are pre-baked across all hosts (e.g.
  // kortix-base, pt-base) and can boot from any host's local copy. Chunked
  // templates (manifestS3Key != null) clear hostId — they're location-
  // independent because any host can materialize the rootfs from S3.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  // Chunked content-addressed template distribution (CAS).
  //
  // When manifestS3Key is set, the template's rootfs.ext4 is stored in S3 as
  // a flat list of 1 MiB SHA-256-keyed chunks plus a small JSON manifest at
  // manifestS3Key. Any host that doesn't already hold rootfsPath locally
  // materializes it by fetching the manifest + missing chunks (most chunks
  // are typically already in /var/platinum/data/cas-chunks/ from prior templates
  // — automatic per-host dedup across Ubuntu-based images).
  //
  // Legacy templates keep manifestS3Key NULL and behave exactly as before:
  // host-pinned rootfsPath, no S3 dependency. Migration is lazy — old
  // templates work unchanged until they're rebuilt.
  manifestS3Key:    text('manifest_s3_key'),
  // Which BUCKET manifest_s3_key lives in. NULL means "resolve from the
  // reader's own PT_S3_BUCKET", which is correct while there is exactly one
  // bucket and ambiguous the moment there are two: a US host handed an
  // EU-built template resolves the key against its own regional bucket and
  // 404s at materialize. sandboxes already carry per-object buckets
  // (snap_refs_bucket / archive_s3_bucket / backup_s3_bucket) for this reason;
  // templates were the gap. Written on build completion from the building
  // host's own bucket, so it records where the bytes actually landed rather
  // than where we assume they are.
  manifestS3Bucket: text('manifest_s3_bucket'),
  manifestSha256:   text('manifest_sha256'),         // integrity check for manifest JSON
  chunkSize:        integer('chunk_size'),           // bytes; null = legacy, expected 1048576 for chunked
  totalSizeBytes:   bigint('total_size_bytes', { mode: 'number' }), // source rootfs byte count
  chunkCount:       integer('chunk_count'),          // total chunks in manifest
  // ── Stateful capture (experimental, opt-in) ──────────────────────────────
  // 'none' (default) = normal cold-boot template. 'stateful' = boot the rootfs,
  // wait for captureCondition, then snapshot the RUNNING VM (warm memory +
  // device state); spawns CoW-fork that warm image (opencode already up) via
  // restore_clone instead of cold-booting. Reuses the warm-pool snapshot
  // machinery (a stateful template is a size-0 on-demand-restore pool). Flag-
  // gated (PT_STATEFUL_TEMPLATES) on the spawn side; cold-boot is always the
  // fallback. See docs/stateful-templates.md.
  capture:          text('capture').notNull().default('none'),   // 'none' | 'stateful'
  // When to snapshot the warm VM: { http: {port,path,timeoutSec} } (probe 2xx)
  // OR { cmd: "<shell>" } (exit 0 == ready). Null = snapshot as soon as the
  // in-guest agent answers (vsock up).
  captureCondition: jsonb('capture_condition').$type<{ http?: { port: number; path: string; timeoutSec?: number }; cmd?: string; timeoutSec?: number }>(),
  // Env vars the CAPTURE BUILDER boots with (capture=stateful only) — lets a
  // template bake per-project state (cloned repo, tokens) into its warm
  // snapshot. Forks inherit the snapshot, so anything secret here ends up in
  // every fork of this template; scope accordingly.
  captureEnv:       jsonb('capture_env').$type<Record<string, string>>(),
  // Last time a sandbox was spawned from this template. Drives the dynamic-pool
  // warm-snapshot resolver (seedBaker): bake/keep-warm the gens actually in USE,
  // never guess "newest by created_at" (which silently diverged from the gen
  // comp boots → permanent cold-boot, caught 2026-06-13). Bumped on every spawn.
  lastUsedAt:       timestamp('last_used_at', { withTimezone: true }),
  // The in-VM agent capability tags a sandbox booted from this template last
  // reported (agent_info caps). NULL = never observed. The volume mount path
  // refuses a template whose observed caps lack 'vol1' up front instead of
  // booting a sandbox whose volume is never mounted.
  guestCaps:        jsonb('guest_caps').$type<string[]>(),
  // When guest_caps was observed. A negative observation (no 'vol1') expires
  // (vol/mounts.ts GUEST_CAPS_NEGATIVE_TTL_MS) so a false one heals.
  guestCapsAt:      timestamp('guest_caps_at', { withTimezone: true }),
  // The guest kernel the build host booted this template with (its
  // hosts.guest_kernel at ratify). The rootfs carries only that kernel's modules
  // — vsock among them — so on a host with a different guest kernel the guest
  // never reaches vsock-ready. Placement requires a host whose guest_kernel
  // matches. NULL = built before this was recorded: placeable anywhere, as before.
  guestKernel:      text('guest_kernel'),
  // The member whose request admitted this build (admitBaseTemplateBuild).
  // NULL = system or admin-token builds and rows from before the column. The
  // build meter attributes the build's minutes to this member for per-member
  // caps; the org pays either way.
  createdBy:        text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // Topology/admin filters. Back-ported from prod (migrations/*.sql).
  hostIdIdx: index('templates_host_id_idx').on(t.hostId).where(sql`${t.hostId} is not null`),
  regionIdx: index('templates_region_idx').on(t.region).where(sql`${t.region} is not null`),
}));

// (Removed: `sessions` + `session_commands` tables. Used by the unused
// /v1/sandboxes/:id/sessions endpoint set; no consumer in dashboard, SDK,
// or CLI. See research/decomposition/02-essential-vs-accidental.md.)

// Outbound webhooks per org — same shape E2B publishes. Events fire on
// every sandbox state transition + template/volume lifecycle. HMAC-SHA256 over
// the JSON body with `secret`, header `x-pt-signature: sha256=<hex>`.
export const webhooks = pgTable('webhooks', {
  id:        text('id').primaryKey(),
  orgId:     text('org_id').notNull().references(() => bauthOrganization.id),
  url:       text('url').notNull(),
  // Legacy plaintext HMAC secret. Superseded by secretEnc (AES-256-GCM at rest,
  // secrets.ts) — kept nullable for the migration window; new rows store only
  // secretEnc and leave this null. Drop in a follow-up once all rows backfilled.
  secret:    text('secret'),
  // `{n,c}` (legacy, context-free) or `{v:2,n,c}` (bound to this row's id and
  // org through the AAD). Read and written only through webhookSecret.ts.
  secretEnc: jsonb('secret_enc').$type<{ v?: 2; n: string; c: string }>(),
  events:    jsonb('events').$type<string[]>().notNull().default([]),
  enabled:   boolean('enabled').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// One row per delivery attempt cycle. The emitter writes a 'pending' row
// up front, posts to the URL, then updates with success/failed. A background
// loop picks failed-but-eligible rows (attempt < max, next_retry_at <= now)
// and retries with exponential backoff: 30s, 2m, 10m, 1h, 6h, then dead_letter.
// Lets users see WHY their webhook isn't firing (4xx, timeout, DNS) instead
// of "I never got it".
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id:                 text('id').primaryKey(),
  webhookId:          text('webhook_id').notNull().references(() => webhooks.id, { onDelete: 'cascade' }),
  orgId:              text('org_id').notNull(),
  event:              text('event').notNull(),
  payload:            jsonb('payload').$type<Record<string, unknown>>().notNull(),
  // pending | success | failed | dead_letter
  status:             text('status').notNull().default('pending'),
  attempt:            integer('attempt').notNull().default(0),  // 0=initial, 1..N=retries
  responseCode:       integer('response_code'),
  responseBodySample: text('response_body_sample'),
  errorMessage:       text('error_message'),
  // null when not eligible to retry (success or dead_letter); populated when
  // status='failed' and attempt < max so the retry loop's WHERE next_retry_at
  // <= now() is the single source of truth.
  nextRetryAt:        timestamp('next_retry_at', { withTimezone: true }),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  finishedAt:         timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  // Picker query: WHERE status='failed' AND next_retry_at <= now()
  retryIdx: index('webhook_deliveries_retry_idx').on(t.status, t.nextRetryAt),
  hookIdx:  index('webhook_deliveries_hook_idx').on(t.webhookId, t.createdAt.desc().nullsFirst()),
}));

// Revoked HMAC port-exposure tokens. The edge proxy checks here before letting a
// signed URL through; tokens with future-expiry are kept until their natural ttl.
export const tokenRevocations = pgTable('token_revocations', {
  token:     text('token').primaryKey(),
  revokedAt: timestamp('revoked_at', { withTimezone: true }).defaultNow().notNull(),
  reason:    text('reason'),
});

// Credentials revoked or changed, for the OTHER control-plane processes.
//
// authenticate() keeps api_keys / bauth_member / bauth_session rows in a
// per-process cache (authCache.ts) and the process that revokes evicts its own
// copy. Every other process — the second colour of a blue-green swap, the US
// control plane — kept accepting a revoked key until its 30 s TTL ran out
// (measured: 30,180 ms EU→US, reports/us-east-repair-2026-09-27.md). Each
// revoke now appends the evicted cache keys here IN ITS OWN TRANSACTION, and
// every process polls for rows it has not seen (authInvalidation.ts).
//
// GLOBAL (db/ownership.ts): the regional copy arrives through the same logical
// replication transaction as the revoke it describes, which is what makes it
// safe for a regional control plane to read it from its replica. Append-only;
// rows older than an hour are pruned, being worthless after one cache TTL.
export const authInvalidations = pgTable('auth_invalidations', {
  id:        bigserial('id', { mode: 'number' }).primaryKey(),
  // An authCacheKey.* string (authCache.ts), never a credential: the public
  // prefix of a key, a member's (org, user) pair, or a session id.
  cacheKey:  text('cache_key').notNull(),
  // clock_timestamp(), not now(): the poller windows on this column, and now()
  // is the START of the writing transaction, which can sit behind an owner-row
  // lock for a while before it commits (api/auth.ts member removal).
  createdAt: timestamp('created_at', { withTimezone: true }).default(sql`clock_timestamp()`).notNull(),
}, (t) => ({
  createdAtIdx: index('auth_invalidations_created_at_idx').on(t.createdAt),
}));

export const sandboxes = pgTable('sandboxes', {
  id: text('id').primaryKey(),
  // Optional human-friendly label. Null when the caller
  // didn't supply one — the dashboard then falls back to showing the id. Unique
  // per-org among non-deleted rows (see nameUniq below): a name is reusable once
  // the sandbox holding it is destroyed. Renameable via PATCH /v1/sandboxes/:id.
  name: text('name'),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Which user created this sandbox — powers per-user spend attribution +
  // limits (userSpendLimits.ts). Nullable: null for system-created VMs whose
  // auth has no user (ADMIN_TOKEN / host / bootstrap tokens). Set once at
  // create from auth.userId; copied onto each billing_event for the user roll-up.
  createdBy: text('created_by'),
  // Parent/child grouping. NULL = a root sandbox; a value = this row is a child
  // of that sandbox. Set once at create and never re-parented, which makes
  // cycles structurally impossible: a parent must already exist to be named.
  // The point is delegation — a client, or an agent holding the CLI INSIDE a
  // sandbox, can spawn a subtree and manage exactly its own descendants without
  // a second grouping primitive. Same org always (enforced at create).
  // ON DELETE SET NULL mirrors hostId: hard-deleting a parent orphans its
  // children rather than silently destroying live compute someone is using.
  // The API refuses to delete a parent that still has live children (409), so
  // a subtree is torn down leaves-first and nothing is destroyed implicitly.
  parentId: text('parent_id').references((): AnyPgColumn => sandboxes.id, { onDelete: 'set null' }),
  templateId: text('template_id').notNull().references(() => templates.id),
  // ON DELETE SET NULL: soft-deleted sandbox rows live on for audit/billing
  // trail; the FK shouldn't pin the hosts row when an operator removes the
  // host. Active sandboxes are blocked separately by the API handler.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  // Region pin: denormalized from the chosen host on placement so cross-region
  // moves require an explicit /restore-from-backup (which re-schedules).
  // Lets the dashboard + scheduler reason about region without joining hosts.
  region: text('region'),
  // (The persistent/ephemeral `type` shorthand was removed — migration 0019.
  // A sandbox's lifecycle is fully described by the auto_* columns below.)
  // Execution backend (base layer for future kinds — see src/runtimes.ts).
  // 'microvm' = Cloud Hypervisor (the only implemented one today). Default keeps
  // every existing + future row a microVM until other runtimes are built.
  runtime: text('runtime').notNull().default('microvm'),
  // Host pool placement (src/hostPools.ts). `pool` / `poolFallback` are what
  // the CREATE asked for (NULL = no pool: general fleet only) and are re-used
  // by every relocation path, so a box re-placed later keeps the same policy.
  // `placedPool` is the pool of the host it actually landed on — stamped by
  // the trg_sandbox_placed_pool trigger whenever host_id changes (migration
  // 0135), never by application code, so no relocation site can forget it.
  // pool='fast' + placedPool='general' is a spillover.
  pool: text('pool'),
  poolFallback: text('pool_fallback'),
  placedPool: text('placed_pool'),
  // The Worker a cell serves — its folder under the org's storage prefix
  // (workers/<name>). Null = the org root, which every cell had before
  // workers existed. Meaningful only for runtimes whose storage the host
  // manages; the create route refuses it elsewhere.
  worker: text('worker'),
  state: text('state').notNull(),
  cpu: integer('cpu').notNull(),
  ramMb: integer('ram_mb').notNull(),
  diskGb: integer('disk_gb').notNull(),
  gpus: integer('gpus').notNull().default(0),
  vsockCid: integer('vsock_cid'),
  internalIp: text('internal_ip'),
  exposedPorts: jsonb('exposed_ports').$type<number[]>().default([]),
  metadata: jsonb('metadata').$type<Record<string, unknown>>().default({}),
  errorMessage: text('error_message'),
  // Auto-lifecycle (cost model). 0 = disabled, -1 = "never".
  autoStopMinutes:   integer('auto_stop_minutes').default(0),   // idle → stopped
  autoArchiveDays:   integer('auto_archive_days').default(0),   // stopped → archived
  autoDeleteDays:    integer('auto_delete_days').default(0),    // archived → deleted
  // stopped/archived → running on an inbound preview request. true (the
  // default) lets the host edge wake the box when a request reaches one of its
  // exposed ports. false means only an explicit POST /start or /resume by the
  // owner brings it back: a caller that tracks its own sandbox state (a stopped
  // row in ITS database) must not find the VM running behind its back.
  autoResume:        boolean('auto_resume').notNull().default(true),
  // Spend cap for this one sandbox, in micro-dollars over its life (max_cost_usd). null = no cap.
  // The budget reaper stops a running sandbox once its usage reaches it, and /start refuses with 402.
  maxCostMicros:     bigint('max_cost_micros', { mode: 'number' }),
  // Hard lifetime (ttl_seconds on create or PATCH): past it the sandbox is
  // DELETED, not stopped (sandboxTtl.ts reapExpiredSandboxes). null = none.
  expiresAt:         timestamp('expires_at', { withTimezone: true }),
  lastActivityAt:    timestamp('last_activity_at', { withTimezone: true }),
  // The instant an existing sandbox was atomically claimed for a start-like
  // lifecycle transition.  This is deliberately distinct from user activity
  // and from started_at: guest traffic may refresh the former while a command
  // is wedged, and the latter is a billing/actual-boot anchor.  The reconciler
  // uses this bounded hand-off clock only before a host command exists.
  lifecycleClaimedAt: timestamp('lifecycle_claimed_at', { withTimezone: true }),
  // When this sandbox last LEFT a state the billing sampler does not bill
  // (anything but running / stopping / stopped). Stamped by the
  // trg_sandbox_billable_since trigger (migration 0102), never by application
  // code, so no transition site can forget it. Billing floors both watermarks'
  // bases here: time parked in failed-start, archived, migrating and the like is
  // not billed on return. NULL = never parked since the column existed.
  billableSince:     timestamp('billable_since', { withTimezone: true }),
  // Default language for /run-code (python | bash | node). Falls back to "python".
  language:          text('language'),
  // Per-sandbox env vars exported to /etc/environment in the guest at boot.
  envVars:           jsonb('env_vars').$type<Record<string, string>>().default({}),
  // Derived from env_vars by the sandboxes_env_derived trigger (drizzle 0137), never
  // written by the app: the names alone, and a counter bumped on every env change.
  // The hot paths read these instead of env_vars itself, an average 24 KB TOASTed
  // jsonb (max 151 KB) that every exec and GET /:id used to fetch (prod 2026-10-16:
  // ~238k execs and ~1M GETs a day, each a TOAST read on a 97 %-hit database).
  // NULL keys = a row the backfill did not reach (archived/deleted): callers fall
  // back to env_vars.
  envVarKeys:        text('env_var_keys').array(),
  envVersion:        integer('env_version').notNull().default(0),
  // Lineage. Set at fork/clone time so the panel can render a tree and we can
  // refuse to delete a parent while live forks reference it.
  forkedFromId:      text('forked_from_id'),
  // Cross-host archive offload. Set when sandbox.archive uploads to S3-
  // compatible object storage; an unarchive on any host can re-fetch from
  // here. If null, archive is local-only and unarchive must run on the host
  // that holds the .tar.zst file. See docs/LIMITATIONS.md.
  archiveS3Bucket:   text('archive_s3_bucket'),
  archiveS3Key:      text('archive_s3_key'),
  archiveS3Etag:     text('archive_s3_etag'),
  archivedSizeBytes: bigint('archived_size_bytes', { mode: 'number' }),
  // When the latest archive completed (api/hosts.ts sandbox.archive completion,
  // reconcileStuckArchive). NULL for an archive older than the column. The age
  // archiveMemoryDrop.ts measures is GREATEST(archived_at, stopped_at): an
  // archive always follows its stop, so a stale stamp from an earlier archive
  // cycle can never make a box look older than its last stop.
  archivedAt:        timestamp('archived_at', { withTimezone: true }),
  // Continuous backup of *running* sandboxes. The cron
  // every 60s queues sandbox.backup for STARTED rows whose lastBackupAt is
  // older than the configured interval. backupState is orthogonal to the
  // lifecycle state so we can show "running, backup in progress" without
  // muddling the start/stop machine. backup* columns track the latest
  // successful upload — if the host dies, /restore-from-backup pulls these
  // bytes onto a freshly-scheduled host.
  backupState:        text('backup_state').default('none'), // none|pending|in_progress|completed|error
  lastBackupAt:       timestamp('last_backup_at', { withTimezone: true }),
  backupS3Bucket:     text('backup_s3_bucket'),
  backupS3Key:        text('backup_s3_key'),
  backupS3Etag:       text('backup_s3_etag'),
  backupSizeBytes:    bigint('backup_size_bytes', { mode: 'number' }),
  // Per-sandbox backup interval. 0 disables continuous backup; the column
  // exists so org admins can override globally for compliance / cost reasons.
  backupIntervalMin:  integer('backup_interval_min').default(60),
  // Set on /restore-from-backup so we can show lineage in the panel and
  // unwind a bad migration ("which host was this on before?").
  prevHostId:         text('prev_host_id'),
  // A memory resume moved to another host: the host it left, set in the same
  // write that moves host_id, and kept until the new host reports the box
  // running (relocationOrigin.ts). While set, that host keeps the sandbox's
  // directory, and a start that fails on the new host sends the box back to it.
  relocationOriginHostId: text('relocation_origin_host_id'),
  // The CPU features (hosts.metadata.cpuFeatures, cpuFeatures.ts) and kernel of
  // the host this box last stopped on, stamped by that stop. cloud-hypervisor
  // compares a memory snapshot against the CPUID of the host it was taken on,
  // so a memory resume elsewhere is placed by this, not by whatever that host
  // reports later. Null for a stop from before the column (or a host that
  // reported none): placement then reads the stop host's current report.
  stopCpuFeatures: jsonb('stop_cpu_features').$type<Record<string, number>>(),
  stopKernelRelease: text('stop_kernel_release'),
  // Cross-host fast-resume — S3 refs for this sandbox's pause-time state.
  // Set by the source host-agent's async upload after pauseAndSave. When
  // present, the migration path enqueues sandbox.fetch_snap on the target
  // (parallel CAS pull from S3) instead of sandbox.transfer (rsync over
  // ssh from the source). Empty fields = fall back to rsync. snapRefsBucket
  // is recorded explicitly so the target host can pull even if the global
  // PT_S3_BUCKET moved between pause and resume — keys are absolute within
  // whatever bucket is named.
  snapRefsBucket:        text('snap_refs_bucket'),
  snapRefsRootfsKey:     text('snap_refs_rootfs_key'),     // vms/<sbx>/rootfs.manifest
  snapRefsRootfsSize:    bigint('snap_refs_rootfs_size', { mode: 'number' }),
  snapRefsMemKey:        text('snap_refs_mem_key'),         // vms/<sbx>/memory.manifest
  snapRefsMemSize:       bigint('snap_refs_mem_size', { mode: 'number' }),
  snapRefsSidecarKey:    text('snap_refs_sidecar_key'),     // immutable generation sidecar
  snapRefsSidecarSize:   bigint('snap_refs_sidecar_size', { mode: 'number' }),
  snapRefsDescriptorKey: text('snap_refs_descriptor_key'),  // immutable generation commit record
  snapRefsDescriptorEtag:text('snap_refs_descriptor_etag'),
  snapRefsGeneration:    text('snap_refs_generation'),
  snapCaptureToken:      text('snap_capture_token'),         // host command id for the latest completed stop
  // The stop epoch (snap_capture_token) the current snap_refs_* were published
  // under. Equal to snap_capture_token = the refs describe the current stop,
  // independent of any later stopped_at restamp. Becomes 'ran:<token>' once the
  // guest runs again, so it never matches after the disk moved on. NULL =
  // unknown (older host, or refs published before this column): time fallback.
  snapRefsCaptureToken:  text('snap_refs_capture_token'),
  snapRefsUploadedAt:    timestamp('snap_refs_uploaded_at', { withTimezone: true }),
  // A DISK-ONLY generation (archiveMemoryDrop.ts, flags.archive_drop_memory):
  // the memory manifest an old archive no longer references, recorded where the
  // CAS live set does not read it (casGC.ts reads snap_refs_mem_key) so the
  // chunk sweep reclaims its chunks, and so a mistake is undone by copying it
  // back (restoreDroppedArchiveMemory) while those chunks are still in
  // chunks/ or chunks-trash/. snap_refs_mem_dropped_gen is the generation it
  // was dropped from: the row is disk-only only while it equals
  // snap_refs_generation, so a later stop's refs void it with no extra write.
  snapRefsMemDroppedKey:  text('snap_refs_mem_dropped_key'),
  snapRefsMemDroppedSize: bigint('snap_refs_mem_dropped_size', { mode: 'number' }),
  snapRefsMemDroppedGen:  text('snap_refs_mem_dropped_gen'),
  snapRefsMemDroppedAt:   timestamp('snap_refs_mem_dropped_at', { withTimezone: true }),
  // Monotonic version number bumped on every /stop. The /internal/hosts/:hostId
  // /sandboxes/:sbxId/snap-refs endpoint bumps this atomically when the source
  // host reports its S3 upload completed — that's the moment a new snap is
  // "the current truth." Replicas in sandbox_replicas reference the
  // snap_version they hold; the /resume scheduler picks a peer whose
  // recorded snap_version matches sandboxes.snap_version so we never
  // restore from a stale warm copy when a newer one exists.
  snapVersion: bigint('snap_version', { mode: 'number' }).notNull().default(0),
  // Org-secrets binding-set counter (design v2 §2). Bumped in the SAME
  // transaction as any bind / unbind / revoke / rotate / secret-delete /
  // org-suspend that changes what this sandbox may spend. NEVER derived from a
  // COUNT and never reset — it is the anti-rollback signal the sealed lease
  // binds into its AAD, so a host holding an old bundle for epoch N cannot
  // present it as current once the CP has moved to N+1. Default 0 = "no
  // bindings have ever existed", which is also the correct value for every
  // sandbox that predates the feature.
  secretsEpoch: bigint('secrets_epoch', { mode: 'number' }).notNull().default(0),
  // The HIGHEST secrets_epoch a host has actually leased for this sandbox.
  //
  // secretsEpoch above is what the control plane WANTS armed; this is what the
  // datapath last asked for. They differ for exactly as long as it takes the
  // holding host to notice — one lease cycle, ~15s — and the difference is the
  // only honest answer to the question a developer actually has after attaching
  // a credential: "is it live yet?". Without it GET /:id/secrets could only ever
  // say "the control plane thinks so", which is the same answer it would give
  // for a sandbox whose host has been unreachable for an hour.
  //
  // Written by the lease handler (api/hosts.ts) alongside the throttled
  // last_used_at stamp, and ONLY when it moves — a host re-leases every sandbox
  // roughly every 15s, so an unconditional write would be an UPDATE storm on the
  // hot path. Never decremented: it is a high-water mark, so a host that briefly
  // reports an older epoch cannot walk the reported state backwards.
  // Default 0 matches secrets_epoch's default, so a sandbox that predates the
  // feature reads as "nothing wanted, nothing leased" rather than as stale.
  secretsLeasedEpoch: bigint('secrets_leased_epoch', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgStateIdx:    index('sbx_org_state_idx').on(t.orgId, t.state),
  // Exact paginated totals include undeleted stopped/archived history. A
  // count-only key deduplicates repeated org IDs instead of scanning the wide
  // (org_id, created_at, id) page index. Built CONCURRENTLY in the hand lane.
  orgLiveCountIdx: index('sandboxes_org_live_count_idx').on(t.orgId).where(sql`${t.deletedAt} is null`),
  hostStateIdx:   index('sbx_host_state_idx').on(t.hostId, t.state),
  forkedFromIdx:  index('sbx_forked_from_idx').on(t.forkedFromId),
  // ON DELETE SET NULL must find every child, including tombstones and rows in
  // other orgs; the live-child inventory index cannot cover the self-FK probe.
  // Built CONCURRENTLY by migrations/2026-10-24-sandboxes-parent-fk-index.sql.
  parentFkIdx: index('sandboxes_parent_fk_idx').on(t.parentId).where(sql`${t.parentId} is not null`),
  // The heartbeat template-warm feed (hosts.ts) runs two correlated subqueries
  // per ready template — `count(*) ... WHERE template_id = t.id` and
  // `max(created_at) ... WHERE template_id = t.id`. The latter has no other
  // filter, so without this index it full-scans sandboxes once per template
  // per heartbeat. In prod that single query was 54% of all DB time
  // (the seq scan dropped 2405→614 buffers, 7.96ms→2.72ms, once indexed).
  // Created live via CREATE INDEX CONCURRENTLY; this keeps fresh deploys in sync.
  templateIdIdx:  index('sbx_template_id_idx').on(t.templateId),
  // The backup-cron's hot path: "running sandboxes whose last backup is old".
  // Without this index it'd full-scan sandboxes every minute.
  backupDueIdx:   index('sbx_backup_due_idx').on(t.backupState, t.lastBackupAt),
  // Back-ported from prod (migrations/*.sql) — all partial, so they index only
  // the live working set, not the soft-deleted tail.
  createdIdx:     index('sandboxes_created_idx').on(t.createdAt.desc().nullsFirst()).where(sql`${t.deletedAt} is null`),
  regionIdx:      index('sandboxes_region_idx').on(t.region).where(sql`${t.region} is not null`),
  // The expiry sweep's scan (sandboxTtl.ts). Built CONCURRENTLY by
  // migrations/2026-12-03-sandboxes-expires-at-index.sql.
  expiresAtIdx:   index('sandboxes_expires_at_idx').on(t.expiresAt).where(sql`${t.expiresAt} is not null and ${t.deletedAt} is null`),
  // One live VM per (host, vsock_cid): the cid-collision guard.
  hostVsockCidUniq: uniqueIndex('sandboxes_host_vsock_cid_uniq').on(t.hostId, t.vsockCid).where(sql`${t.deletedAt} is null and ${t.vsockCid} is not null`),
  // One live name per org. Partial (deleted_at is null) so a name frees up when
  // its sandbox is destroyed — reusable once destroyed.
  // NULL names are unconstrained (many sandboxes can be nameless).
  orgNameUniq: uniqueIndex('sandboxes_org_name_uniq').on(t.orgId, t.name).where(sql`${t.deletedAt} is null and ${t.name} is not null`),
  // The peer-group read (peerGroups.ts) runs FLEET-WIDE every 10s and had
  // nothing to stand on. Measured on 200k sandboxes with 20k live and ZERO
  // cells — every fleet today — it fell back to sandboxes_created_idx, walked
  // all 20,000 live rows, filtered every one out and returned nothing:
  // 2855 buffers / 8.419ms, against 1 buffer / 0.011ms once indexed. That is
  // worse than the query sbx_template_id_idx above exists for, which was 54%
  // of all DB time in prod.
  // Partial on all three predicates, so it is EMPTY until a cell actually runs
  // and costs nothing to maintain before then. host_id leads because the read
  // buckets by host; org_id and id follow so the scan stays index-only.
  // Created live via CREATE INDEX CONCURRENTLY (migrations/2026-08-29-cell-
  // peer-group-index.sql), because `sandboxes` is a hot table and a plain
  // CREATE INDEX in the transactional migrator blocks writers for the whole
  // build. Declared here so fresh deploys stay in sync — the same split
  // sbx_template_id_idx above uses.
  // Every cell in any state, by Worker: the admin Workers view (cellStates.ts).
  // Built CONCURRENTLY by migrations/2026-10-23-sandboxes-cells-index.sql.
  cellsIdx: index('sandboxes_cells_idx').on(t.orgId, t.worker)
    .where(sql`${t.runtime} = 'cell' and ${t.deletedAt} is null`),
  // Public Worker inventory counts every undeleted association, not only cell
  // runtimes: worker/runtime is validated by the API, not constrained by the DB.
  // Keep the admin runtime-cell index above; build this distinct sparse index
  // CONCURRENTLY via migrations/2026-10-23-sandboxes-worker-associations-index.sql.
  workerAssociationsIdx: index('sandboxes_worker_associations_idx').on(t.orgId, t.worker)
    .where(sql`${t.deletedAt} is null and ${t.worker} is not null`),
  cellPeersIdx: index('sbx_cell_peers_idx').on(t.hostId, t.orgId, t.id)
    .where(sql`${t.deletedAt} is null and ${t.state} = 'running' and ${t.runtime} = 'cell'`),
}));

// Opt-in idempotency records for POST /v1/sandboxes. One row per
// (org, actor, Idempotency-Key). Written INSIDE the same transaction as the
// sandbox row (success arm only), so a key can never exist without its VM and
// a VM created under a key always has its key: the unique index is the
// correctness mechanism, every lookup around it is an optimisation.
//
// actor_key is apiKeyId ?? userId ?? 'org', never the bare org: created_by is
// per-user and the per-user spend limits gate on (org, user), so an org-wide
// key namespace would let one member's trivial key ('1') hand them another
// member's sandbox.
//
// No FK to sandboxes: sandbox rows soft-delete and are hard-purged at 30 d,
// while these rows are 24 h ephemeral (swept by the reconciler). A key whose
// sandbox is gone, deleted or failed-start is treated as a corpse and dropped
// rather than replayed.
//
// The unique index name must contain neither 'org_name' nor 'vsock': the
// create handler's 23505 catch substring-matches both.
export const sandboxIdempotencyKeys = pgTable('sandbox_idempotency_keys', {
  orgId:       text('org_id').notNull(),
  actorKey:    text('actor_key').notNull(),
  key:         text('key').notNull(),
  sandboxId:   text('sandbox_id').notNull(),
  requestHash: text('request_hash').notNull(),
  // Canonical public-safe desired facts used to validate a later status
  // receipt after an ambiguous host response. Never store host paths, URLs,
  // credentials or arbitrary host output here.
  expected: jsonb('expected'),
  // Best-effort copy of the original 201 body, minus the `exposed` array
  // (preview tokens are deliberately not persisted a second time). NULL when
  // the CP died between COMMIT and the post-response update; the replay then
  // reconstructs a minimal body from the sandbox row.
  response:    jsonb('response').$type<Record<string, unknown>>(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgActorKeyUniq: uniqueIndex('sbx_idem_org_actor_key_uniq').on(t.orgId, t.actorKey, t.key),
  createdAtIdx:    index('sbx_idem_created_at_idx').on(t.createdAt),
}));

// The opt-in Idempotency-Key on POST /v1/sandboxes/:id/processes: one row per
// (sandbox, caller, key), written BEFORE the process is started. `handle` is
// NULL until the start is answered; a retry finds the row and is answered the
// original handle (replayed: true), or, while handle is still NULL (a start in
// flight, or one whose outcome was lost), 409 idempotency_in_progress: never a
// second process. Swept after 24 h (reconciler.ts), like sandbox_idempotency_keys.
export const sandboxProcessIdempotencyKeys = pgTable('sandbox_process_idempotency_keys', {
  sandboxId:   text('sandbox_id').notNull(),
  actorKey:    text('actor_key').notNull(),
  key:         text('key').notNull(),
  requestHash: text('request_hash').notNull(),
  handle:      text('handle'),
  pid:         integer('pid'),
  pty:         boolean('pty').notNull().default(false),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk:           primaryKey({ name: 'sandbox_process_idempotency_keys_pkey', columns: [t.sandboxId, t.actorKey, t.key] }),
  createdAtIdx:    index('sbx_proc_idem_created_at_idx').on(t.createdAt),
}));

// In-flight admissions for POST /v1/sandboxes when the create skips the
// per-org spawn lock (limits.spawn_skip_lock_unlimited_orgs). One row per
// create that the in-flight cap admitted and whose sandbox row is not
// committed yet. sandbox_spawn_admit() (migration 0142) counts these plus the
// org's provisioning/starting sandboxes and inserts one in a single short
// statement, so the cap holds without serializing the create transaction.
//
// A row lives from admission until the create's own transaction deletes it in
// the same commit that inserts the sandbox, or until the create gives it back
// on any refusal or error. A crashed create's row stops counting at expires_at
// and is swept by the next admission for that org. See spawnInflightGate.ts.
//
// No FK to the org: the org table is global and this one is regional, and an
// admission is seconds-long state nobody else reads.
export const sandboxSpawnAdmissions = pgTable('sandbox_spawn_admissions', {
  id:        text('id').primaryKey(),
  orgId:     text('org_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  // The resources this create asks for, so a concurrent admission counts them
  // against the org's aggregate pool before the sandbox row exists
  // (sandbox_spawn_admit_pool, migration 0168). 0 on rows written by the
  // in-flight-only sandbox_spawn_admit.
  cpu:       integer('cpu').default(0).notNull(),
  ramMb:     integer('ram_mb').default(0).notNull(),
  diskGb:    integer('disk_gb').default(0).notNull(),
}, (t) => ({
  orgExpiresIdx: index('sandbox_spawn_admissions_org_expires_idx').on(t.orgId, t.expiresAt),
}));

// Allocated compute per org, region and host pool, sampled every 5 minutes by
// the leader (capacitySampler.ts). The demand side of the capacity plan: its
// peak and p95 over 7 days, against the fleet's allocatable capacity, say how
// many hosts to buy (capacityPlan.ts). pool is the pool the sandboxes LANDED in
// (sandboxes.placed_pool), so a dedicated pool's spill onto the general fleet
// counts against the general fleet. Kept 35 days.
export const capacitySamples = pgTable('capacity_samples', {
  ts:        timestamp('ts', { withTimezone: true }).notNull(),
  region:    text('region').notNull(),
  pool:      text('pool').notNull(),
  orgId:     text('org_id').notNull(),
  sandboxes: integer('sandboxes').notNull(),
  cpu:       integer('cpu').notNull(),
  ramMb:     bigint('ram_mb', { mode: 'number' }).notNull(),
  diskGb:    integer('disk_gb').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.ts, t.region, t.pool, t.orgId] }),
  orgTsIdx: index('capacity_samples_org_ts_idx').on(t.orgId, t.ts),
}));

// ── Admin rollups (adminRollups.ts) ─────────────────────────────────────────
// What the admin panel's analytics read instead of raw rows. Prod 2026-11-08:
// inference.json scanned inference_requests nine times per load (7 and 30 days
// never answered), profitability.json scanned 254k billing_events rows five
// times (55 s for 24 h, 7 and 30 days 503), metrics.json read all 893k
// host_commands (14 s). The region leader keeps these current every 5 minutes;
// a page reads at most 720 hours of small rows. REGIONAL, like their sources.

/** Metered usage per hour, apportioned exactly as usageSeries does. */
export const adminUsageHourly = pgTable('admin_usage_hourly', {
  bucket:    timestamp('bucket', { withTimezone: true }).notNull(),
  orgId:     text('org_id').notNull(),
  eventType: text('event_type').notNull(),
  sizeClass: text('size_class').notNull(),
  quantity:  doublePrecision('quantity').notNull(),
  /** Σ usageMicros(): the µ$ every billing reader sums. */
  micros:    doublePrecision('micros').notNull(),
  /** Σ quantity × unit_price_micros, undivided (request revenue reads it). */
  qtyPrice:  doublePrecision('qty_price').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.bucket, t.orgId, t.eventType, t.sizeClass] }),
}));

/** Inference requests per hour and group. Empty strings / 0 stand for NULL in the key. */
export const adminInferenceHourly = pgTable('admin_inference_hourly', {
  bucket:      timestamp('bucket', { withTimezone: true }).notNull(),
  orgId:       text('org_id').notNull(),
  upstream:    text('upstream').notNull(),
  model:       text('model').notNull(),
  status:      text('status').notNull(),
  errorClass:  text('error_class').notNull(),
  httpStatus:  integer('http_status').notNull(),
  requests:    integer('requests').notNull(),
  failedOver:  integer('failed_over').notNull(),
  inputTokens:       doublePrecision('input_tokens').notNull(),
  cachedInputTokens: doublePrecision('cached_input_tokens').notNull(),
  outputTokens:      doublePrecision('output_tokens').notNull(),
  chargeMicros:       doublePrecision('charge_micros').notNull(),
  upstreamCostMicros: doublePrecision('upstream_cost_micros').notNull(),
  /** Σ total_ms of served requests: busy time, for average concurrency. */
  busyMs:      doublePrecision('busy_ms').notNull(),
  /** Log-scale histograms of served requests (adminRollups.ts HIST): ttft and total. */
  ttftHist:    integer('ttft_hist').array().notNull(),
  totalHist:   integer('total_hist').array().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.bucket, t.orgId, t.upstream, t.model, t.status, t.errorClass, t.httpStatus] }),
}));

/** Per upstream and hour: the busiest minute, TTFT phase histograms, and attempts that did not serve. */
export const adminInferenceUpstreamHourly = pgTable('admin_inference_upstream_hourly', {
  bucket:     timestamp('bucket', { withTimezone: true }).notNull(),
  upstream:   text('upstream').notNull(),
  peakMinuteBusyMs: doublePrecision('peak_minute_busy_ms').notNull(),
  phasesN:    integer('phases_n').notNull(),
  /** One histogram per adminRollups.ts PHASE_KEYS entry, concatenated. */
  phasesHist: integer('phases_hist').array().notNull(),
  /** { "<outcome>|<status>": n } for attempts on this upstream that did not serve. */
  failovers:  jsonb('failovers').notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.bucket, t.upstream] }),
}));

/** host_commands latency per UTC day and op, exact (percentile_cont over the day's rows). */
export const adminOpLatencyDaily = pgTable('admin_op_latency_daily', {
  day:        text('day').notNull(),
  op:         text('op').notNull(),
  n:          integer('n').notNull(),
  failed:     integer('failed').notNull(),
  excluded:   integer('excluded').notNull(),
  avgMs:      doublePrecision('avg_ms'),
  p99Ms:      doublePrecision('p99_ms'),
  queueAvgMs: doublePrecision('queue_avg_ms'),
  queueP99Ms: doublePrecision('queue_p99_ms'),
  runAvgMs:   doublePrecision('run_avg_ms'),
  runP99Ms:   doublePrecision('run_p99_ms'),
  computedAt: timestamp('computed_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.day, t.op] }),
}));

// Per-sandbox warm-cache replicas. After a sandbox's stop-snap finishes
// uploading to S3, the CP enqueues `sandbox.warm_chunks` to each family
// peer of the source host. The peer downloads the snap's chunks into its
// local CAS cache (NOT into a rootfs.ext4 — chunks only, ~zero disk
// write amplification) and then UPSERTs a row here. The /resume
// scheduler reads this table to pick a peer whose snap_version matches
// the current sandboxes.snap_version — that peer can restore with
// near-zero S3 traffic (everything is already on its NVMe). Without
// this layer, /resume on a saturated source host falls into the
// 190-second cold cross-host fetch path we measured 2026-05-28.
//
// snap_version is the join key, not just metadata. A peer that warmed
// the previous version of a sandbox's snap (because /stop ran twice in
// short succession) is NOT a fast-resume candidate for the newer
// version — the manifests don't match. Cascade on either sandbox or
// host deletion: replicas are derived state, never load-bearing.
export const sandboxReplicas = pgTable('sandbox_replicas', {
  sandboxId:   text('sandbox_id').notNull().references(() => sandboxes.id, { onDelete: 'cascade' }),
  hostId:      text('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  snapVersion: bigint('snap_version', { mode: 'number' }).notNull(),
  warmedAt:    timestamp('warmed_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk: primaryKey({ name: 'sandbox_replicas_pkey', columns: [t.sandboxId, t.hostId] }),
  // /resume's hot query: "give me healthy replicas of this sandbox's
  // current snap_version, ordered by warmed_at." Indexed on
  // (sandbox_id, snap_version) so the planner avoids a full table scan
  // when there are thousands of sandboxes with replicas across the fleet.
  sandboxVersionIdx: index('replicas_sandbox_version_idx').on(t.sandboxId, t.snapVersion),
}));

// Pending commands the host agent should execute. Host agent polls for new rows.
// Simple queue: one row per command, status transitions: pending → in_progress → done|failed,
// and in_progress → pending on a re-queue (hostCommandStatus.ts has the set and the diagram).
export const hostCommands = pgTable('host_commands', {
  id: text('id').primaryKey(),
  // ON DELETE CASCADE: host_commands is a queue, not an audit log
  // (audit_events covers that). When an operator removes a host, the
  // queue's purpose is over — cascade the rows.
  hostId: text('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  sandboxId: text('sandbox_id'),
  op: text('op').notNull(), // 'sandbox.create' | 'sandbox.exec' | 'sandbox.stop' | 'sandbox.delete'
  payload: jsonb('payload').notNull(),
  status: text('status').notNull().default('pending'),
  result: jsonb('result'),
  errorMessage: text('error_message'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  pickedAt: timestamp('picked_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  // Delivery receipt. Set when the host-agent ACKs that it RECEIVED the
  // command (POST /commands/ack, fired right after a successful poll).
  // A picked-but-never-acked command means the poll RESPONSE was lost in
  // transit (CP marked it in_progress, host never saw it) — the poll query
  // redelivers those after 3s instead of letting them rot until the
  // visibility timeout (was a 3-min hang → failed spawn; hit live via
  // Cloudflare dropping poll responses 2026-06-09).
  ackedAt: timestamp('acked_at', { withTimezone: true }),
  // Per-op visibility timeout: seconds since picked_at after which the
  // reconciler marks an in_progress command as failed (assumes the
  // host-agent crashed). User-facing ops (exec, files, run-code) set
  // 60s; background ops (archive, backup) set 1800s. Default protects
  // legacy enqueuers that haven't been updated.
  visibilityTimeoutS: integer('visibility_timeout_s').notNull().default(1800),
  // Retry counters. attempts is bumped each time a failed command is
  // re-enqueued (status flipped back to 'pending' + picked_at cleared).
  // When attempts >= max_attempts the command stays failed and the
  // sandbox/volume row gets its failed-state propagation. Default
  // max_attempts=1 means "no retry" — opt-in per op.
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(1),
}, (t) => ({
  hostStatusIdx: index('cmd_host_status_idx').on(t.hostId, t.status, t.createdAt),
  // Back-ported from prod (migrations/*.sql).
  createdIdx:    index('host_cmd_created_idx').on(t.createdAt.desc().nullsFirst()),
  sbxIdx:        index('host_commands_sbx_idx').on(t.sandboxId).where(sql`${t.sandboxId} is not null`),
}));

// legacy: dropped in a later contract migration
export const volumes = pgTable('volumes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Immutable id addresses backing storage; this is the mutable, user-facing
  // label.  The database enforces case-insensitive uniqueness among live rows.
  // The DB-side legacy trigger turns this sentinel into local-<id> for an old
  // control-plane binary during a rolling deploy/rollback. Current callers
  // always provide a validated user-facing name.
  name: text('name').notNull(),
  // local keeps the pre-existing sparse ext4/virtio-blk behaviour.  shared is
  // object-backed and deliberately has no host-local backing path.
  type: text('type').notNull().default('local'), // local | shared
  // The database makes this non-null after its rolling-safe backfill. Keep
  // the Drizzle field nullable only so an older binary can rely on the DB
  // trigger during a mixed-version rollout; it can never default to JuiceFS.
  driver: text('driver'), // local | object_fuse | juicefs
  // The CUSTOMER-FACING product kind, deliberately not the storage engine.
  // Every row written from now on is a plain 'volume'; the engine behind it is
  // an operational detail that no tenant chose and cannot act on. NULL means
  // "written before the product was unified", and publicVolume() derives the
  // legacy badge ('local-legacy' / 'shared-object-legacy') from the driver for
  // exactly those rows. Nullable and never backfilled on purpose: the null is
  // the evidence that the row predates the unification.
  kind: text('kind'), // null (legacy) | volume
  // ON DELETE SET NULL: a soft-deleted volume still references its host
  // via FK; SET NULL keeps the audit row intact when the host is removed.
  // Live volumes block the host delete via the API handler's volume_count check.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),  // null until first attach
  sizeGb: integer('size_gb').notNull(),
  backingType: text('backing_type').notNull().default('local_nvme'), // 'local_nvme' | 'scaleway_sbs'
  // Immutable non-secret identity of the endpoint/region/bucket/prefix that
  // owned this Shared Volume at creation. Config drift must fail closed rather
  // than silently remap the stable volume id into a different object namespace.
  // NULL for Local Volumes and legacy Shared rows, which remain inaccessible
  // until explicitly reconciled by a future operator migration.
  storageConfigFingerprint: text('storage_config_fingerprint'),
  // vold writes available, deleted and retired (a legacy row an admin retired);
  // the other values are the legacy drivers' vocabulary, still on old rows
  // (volumes_state_ck).
  state: text('state').notNull(),                                      // available | deleted | retired | legacy: pending attaching attached detaching restoring deleting failed
  attachedTo: text('attached_to').references(() => sandboxes.id, { onDelete: 'set null' }),
  // A volume a sandbox owns (a create's exclusive mount with
  // delete_with_sandbox, or the copy a fork of a root-volume sandbox made of
  // the source's exclusive mount): attached_to names the sandbox and the
  // volume is deleted once that sandbox is (rootVolume.ts reapRootVolumes).
  // Root volumes say the same with mount_path '/'.
  deleteWithSandbox: boolean('delete_with_sandbox').notNull().default(false),
  mountPath: text('mount_path').default('/mnt/data'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  // Shared deletion is asynchronous: retain an observable tombstone while the
  // isolated object namespace is being reaped.  Local rows leave these null.
  deletionStartedAt: timestamp('deletion_started_at', { withTimezone: true }),
  deletionCompletedAt: timestamp('deletion_completed_at', { withTimezone: true }),
  deletionError: text('deletion_error'),
  // Read by the runner caches' listing (runners/apiCaches.ts used_bytes).
  usageBytes: bigint('usage_bytes', { mode: 'number' }).notNull().default(0),
  objectCount: integer('object_count').notNull().default(0),
  generation: integer('generation').notNull().default(1),
  // ── Volumes v1 (type='vol', driver='vold') ──────────────────────────────
  // The volume is a chain of commits in S3 under <prefix>/vol/<org>/; the row
  // holds the head pointer and the numbers the API shows. Every column above
  // this block that is not reused (see vol/service.ts) stays NULL/default and is
  // never read for driver='vold'.
  headCommitId: text('head_commit_id'),
  commitSeq: bigint('commit_seq', { mode: 'number' }).notNull().default(0),
  // The highest head seq whose blocks are all in S3. Equal to commit_seq
  // unless a fast-acked commit's blocks are still only on host and L2 NVMe
  // (volume_pending_blocks); a lost fast ack rewinds the head to it.
  durableSeq: bigint('durable_seq', { mode: 'number' }).notNull().default(0),
  maxBytes: bigint('max_bytes', { mode: 'number' }),
  logicalBytes: bigint('logical_bytes', { mode: 'number' }).notNull().default(0),
  fileCount: bigint('file_count', { mode: 'number' }).notNull().default(0),
  // Billed quantity. Written ONLY by the daily block sweep (vol/service.ts
  // recordSweep), so commits never fragment a billing interval; the growth it
  // measures is billed back to its commits there.
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull().default(0),
  // What the last completed block sweep measured, and the clock of that run:
  // the next sweep bills growth back to the commits after it. NULL swept_at:
  // never swept, so every commit counts.
  sweptBytes: bigint('swept_bytes', { mode: 'number' }).notNull().default(0),
  sweptAt: timestamp('swept_at', { withTimezone: true }),
  lastCommitAt: timestamp('last_commit_at', { withTimezone: true }),
  temporary: boolean('temporary').notNull().default(false),
  tempHeartbeatAt: timestamp('temp_heartbeat_at', { withTimezone: true }),
  gatewayHostId: text('gateway_host_id').references(() => hosts.id, { onDelete: 'set null' }),
  region: text('region'),
  forkedFromVolumeId: text('forked_from_volume_id'),
  forkedFromCommitId: text('forked_from_commit_id'),
  // How long createVolume / forkVolume took, request work up to this row's
  // insert. The public status page's volume create and fork medians read it
  // (status.ts). NULL: made before the column, or by another path.
  createMs: integer('create_ms'),
  // A block volume's storage format: 2, the one format (vol/service.ts
  // assertFormat2). NULL on a shared volume, which has no block format.
  volFormat: integer('vol_format').default(2),
  // How mounts stay in step: 'drive' syncs both ways on its own and keeps
  // both versions of a file two writers changed; 'git' is explicit commit and
  // pull with per-file last-writer-wins. Rows from before the column are git.
  // Mount mechanism, fixed at create (0191): 'block' = the ext4 volume
  // (vold, every volume before shared volumes); 'sharedfs' = the shared
  // file system (hosts/sharedfs), served to guests over the node-share path.
  fsType: text('fs_type').notNull().default('block'),
  syncMode: text('sync_mode').notNull().default('git'),
  // What an acknowledged fsync survives (docs/internal/shared-volumes.md,
  // milestone A). 'async': a host loss loses at most the RPO (M0's bound);
  // 'fsync': an acknowledged fsync survives the host, on a single-writer
  // mount (root, exclusive) on a host at vol_v >= 15. Rows from before the
  // column are async.
  durability: text('durability').notNull().default('async'),
  // The volume's own history retention (vol/retention.ts parseRetention), set
  // at create or by PATCH: {"mode":"never_expire"[,"max_stored_bytes":N]} or
  // {"mode":"window","days":D,"keep_last":K}. NULL: the default policy
  // (vol/policy.ts historyPolicy), every volume before 0241.
  retention: jsonb('retention').$type<{ mode: 'never_expire'; max_stored_bytes?: number } | { mode: 'window'; days: number; keep_last: number }>(),
  // The member a volume's storage spend is attributed to for per-member caps
  // (userSpendLimits.ts); the org wallet still pays. Set once at create from
  // auth.userId; a sandbox's own root volume carries the sandbox's creator.
  // Nullable like sandboxes.created_by: NULL (system callers, rows from before
  // the column) counts toward the org cap only.
  createdBy: text('created_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
}, (t) => ({
  stateCk: check('volumes_state_ck', sql`${t.state} in ('pending','available','attaching','attached','detaching','restoring','deleting','deleted','failed','retired')`),
  // Soft-deleted names are reusable; live names are case-insensitive per org.
  // v1 names and legacy names are separate namespaces: a legacy row the v1 API
  // cannot show or delete must not take a name away from a v1 volume.
  orgLiveNameCiUq: uniqueIndex('volumes_org_live_name_ci_uq')
    .on(t.orgId, sql`lower(${t.name})`)
    .where(sql`${t.deletedAt} is null and ${t.driver} = 'vold'`),
  legacyOrgLiveNameCiUq: uniqueIndex('volumes_legacy_org_live_name_ci_uq')
    .on(t.orgId, sql`lower(${t.name})`)
    .where(sql`${t.deletedAt} is null and ${t.driver} is distinct from 'vold'`),
  volOrgLiveIdx: index('volumes_vold_org_live_idx').on(t.orgId, t.createdAt).where(sql`${t.driver} = 'vold' and ${t.deletedAt} is null`),
  // The list pages by id within an org: this walks one page instead of
  // sorting the whole org. Built CONCURRENTLY from the hand lane
  // (migrations/2026-10-08-volumes-org-live-id-index.sql) so the build never
  // blocks writes; declared here so the drizzle snapshot stays in sync.
  volOrgLiveIdIdx: index('volumes_vold_org_live_id_idx').on(t.orgId, t.id).where(sql`${t.driver} = 'vold' and ${t.deletedAt} is null`),
  typeCk: check('volumes_type_ck', sql`${t.type} in ('local', 'shared', 'vol')`),
  fsTypeCk: check('volumes_fs_type_ck', sql`${t.fsType} in ('block', 'sharedfs')`),
  driverCk: check('volumes_driver_ck', sql`${t.driver} is null or (${t.type} = 'local' and ${t.driver} = 'local') or (${t.type} = 'shared' and ${t.driver} in ('object_fuse', 'juicefs')) or (${t.type} = 'vol' and ${t.driver} = 'vold')`),
  generationCk: check('volumes_generation_ck', sql`${t.generation} > 0`),
}));

// Where each volume lives. A volume's rows and blocks belong to one region's
// database and bucket (volumes is REGIONAL); this GLOBAL copy of its name and
// home is what lets another region's control plane answer "it lives in
// eu-west" instead of "not found", and send a create that mounts it there.
// Written by the owning region through dbGlobal, best effort, and kept true by
// that region's reconcile (vol/directory.ts). No FK: the volume is in another
// database. Not unique on name: two regions may already hold the same name,
// and a local volume always wins a lookup.
export const volumeDirectory = pgTable('volume_directory', {
  volumeId: text('volume_id').primaryKey(),
  orgId: text('org_id').notNull(),
  name: text('name').notNull(),
  // The public region (eu-west, us-east) whose control planes own the volume.
  region: text('region').notNull(),
  // The storage namespace that holds its blocks (volumes.storage_config_fingerprint):
  // the real mount boundary, finer than a region once a region has two buckets.
  storageFingerprint: text('storage_fingerprint'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgNameIdx: index('volume_directory_org_name_idx').on(t.orgId, sql`lower(${t.name})`).where(sql`${t.deletedAt} is null`),
  regionIdx: index('volume_directory_region_idx').on(t.region).where(sql`${t.deletedAt} is null`),
}));

// ── Volumes v1 ─────────────────────────────────────────────────────────────
// One row per commit. The head chain is the on_head rows ordered by seq; side
// commits (seq NULL) are what a writer produced against a stale base, folded
// into the head by a merge. commit.json in S3 mirrors every row, so the chain
// can be rebuilt from the bucket alone.
// When the retention pass next has a reason to read a volume (vol/gc.ts
// nextRetentionVisit). Its own table: an UPDATE of volumes fires the billing
// and org-usage triggers, and this row is written on every read. retention:
// the setting (volumes.retention) the visit that wrote the row applied; NULL
// also for a row written before 0241. A never_expire value means none of the
// volume's commits is expired: a visit then reads no commit (retainVolume).
export const volumeRetentionMarks = pgTable('volume_retention_marks', {
  volumeId: text('volume_id').primaryKey(),
  visitedAt: timestamp('visited_at', { withTimezone: true }).notNull(),
  nextAt: timestamp('next_at', { withTimezone: true }).notNull(),
  retention: jsonb('retention').$type<{ mode: 'never_expire'; max_stored_bytes?: number } | { mode: 'window'; days: number; keep_last: number }>(),
});

// A customer's bucket connected to a volume (vol/source): its objects are
// copied in as files (import) and changed files copied back (export).
// keys_enc is the access key pair, sealed with the org-secrets keyring under
// its own purpose and bound to this row and its endpoint host (vol/source/keys.ts);
// it is cleared on disconnect and never read by any API.
export const volumeSources = pgTable('volume_sources', {
  id: text('id').primaryKey(), // vsrc_<ulid>
  orgId: text('org_id').notNull(),
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  provider: text('provider').notNull(), // aws|r2|gcs|tigris|custom
  endpoint: text('endpoint').notNull(),
  region: text('region').notNull(),
  bucket: text('bucket').notNull(),
  prefix: text('prefix').notNull().default(''),
  keysEnc: jsonb('keys_enc'),
  // The commit both sides last agreed at: changes after it (the commit diff)
  // count as changed in the volume.
  watermarkCommitId: text('watermark_commit_id'),
  // An import batch whose commit may have landed before its records were
  // saved: {commitId, rows}. The next run finishes it (vol/source/mover.ts).
  pendingBatch: jsonb('pending_batch'),
  lastImportAt: timestamp('last_import_at', { withTimezone: true }),
  lastExportAt: timestamp('last_export_at', { withTimezone: true }),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  disconnectedAt: timestamp('disconnected_at', { withTimezone: true }),
}, (t) => ({
  // One connected bucket per volume.
  volumeLive: uniqueIndex('volume_sources_volume_live_uniq').on(t.volumeId).where(sql`${t.disconnectedAt} IS NULL`),
  org: index('volume_sources_org_idx').on(t.orgId),
}));

// What each object and its file looked like when the two sides last agreed:
// the sync rules compare both sides against it (vol/source/decide.ts).
export const volumeSourceObjects = pgTable('volume_source_objects', {
  sourceId: text('source_id').notNull().references(() => volumeSources.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  etag: text('etag'),
  size: bigint('size', { mode: 'number' }),
  lastModified: timestamp('last_modified', { withTimezone: true }),
  // The file as it stood after the sync (null = treat as changed in the volume).
  fileSize: bigint('file_size', { mode: 'number' }),
  fileMtime: bigint('file_mtime', { mode: 'number' }),
  syncedCommitId: text('synced_commit_id'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ name: 'volume_source_objects_pkey', columns: [t.sourceId, t.key] }),
}));

// One sync run. Postgres is the queue: a run is claimed with a lease and
// resumed by whichever control plane finds the lease lapsed (vol/source/runs.ts).
export const volumeSourceRuns = pgTable('volume_source_runs', {
  id: text('id').primaryKey(), // vsr_<ulid>
  sourceId: text('source_id').notNull().references(() => volumeSources.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  volumeId: text('volume_id').notNull(),
  direction: text('direction').notNull(), // import|export
  state: text('state').notNull().default('queued'), // queued|running|done|failed
  leaseOwner: text('lease_owner'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  copied: integer('copied').notNull().default(0),
  copiedBytes: bigint('copied_bytes', { mode: 'number' }).notNull().default(0),
  unchanged: integer('unchanged').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  conflicts: integer('conflicts').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  // The first problem paths ({path, reason}), bounded by the runner.
  problems: jsonb('problems').notNull().default([]),
  error: jsonb('error'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  // One run at a time per volume.
  volumeActive: uniqueIndex('volume_source_runs_volume_active_uniq').on(t.volumeId).where(sql`${t.state} IN ('queued', 'running')`),
  source: index('volume_source_runs_source_idx').on(t.sourceId, t.createdAt),
}));

export const volumeCommits = pgTable('volume_commits', {
  id: text('id').primaryKey(),
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  orgId: text('org_id').notNull(),
  seq: bigint('seq', { mode: 'number' }),
  onHead: boolean('on_head').notNull().default(false),
  kind: text('kind').notNull(), // init|fast|side|merge|api|restore|fork|import|orphan
  parentId: text('parent_id'),
  baseId: text('base_id'),
  mergedFrom: jsonb('merged_from').$type<string[]>().notNull().default([]),
  authorKind: text('author_kind').notNull(), // sandbox|api_key|user|system
  authorId: text('author_id'),
  // Who the authenticated author wrote this commit for, and why, as the
  // caller sent them (vol/validate.ts parseOnBehalfOf, parseMessage). Added to
  // author_kind/author_id, never in place of them. NULL: the caller said
  // nothing (every commit before 0220, and every mount commit).
  onBehalfOf: jsonb('on_behalf_of').$type<{ kind: string; id: string; label: string }>(),
  message: text('message'),
  sandboxId: text('sandbox_id'),
  mountId: text('mount_id'),
  // Non-empty for a sub_path mount's side commit: its image is that
  // subdirectory re-rooted, never the whole volume. Restore, fork and tag
  // refuse (or redirect) such a commit on this alone.
  subPath: text('sub_path').notNull().default(''),
  imageSha: text('image_sha').notNull(),
  // NULL: the commit was accepted without its file index (ptxp-v2 P1, a
  // single-writer mount under flags.vol_async_index_enabled) and the host
  // has not reported it yet (vol/hostApi.ts hostCommitIndexed). The data is
  // the image; only the files API, which reads the index, waits for it.
  indexSha: text('index_sha'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  logicalBytes: bigint('logical_bytes', { mode: 'number' }).notNull().default(0),
  fileCount: bigint('file_count', { mode: 'number' }).notNull().default(0),
  stats: jsonb('stats').notNull().default({}),
  // The mount generation (a node replica's epoch) that made a mount's commit;
  // NULL before 0156 and for commits no mount made (vol/commits.ts givenBase).
  generation: integer('generation'),
  overwritten: jsonb('overwritten').$type<Array<{ path: string; reason: string }>>().notNull().default([]),
  overwrittenCount: integer('overwritten_count').notNull().default(0),
  s3Written: boolean('s3_written').notNull().default(false),
  // False while metadata the host sent inline (volume_commit_meta) has not
  // reached S3. commit.json waits for it; purge skips it.
  metaFlushed: boolean('meta_flushed').notNull().default(true),
  expiredAt: timestamp('expired_at', { withTimezone: true }),
  purgedAt: timestamp('purged_at', { withTimezone: true }),
  // Set by a redaction (vol/redact.ts, POST /v1/volumes/{v}/redactions) with
  // expired_at and purged_at: every read of the version answers 410
  // version_redacted, its files are deleted, and the row stays as the
  // tombstone the history lists (the purged-commit reaper skips it). NULL for
  // every row before 0242.
  redactedAt: timestamp('redacted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  seqUq: uniqueIndex('volume_commits_volume_seq_uq').on(t.volumeId, t.seq).where(sql`${t.seq} is not null`),
  volCreatedIdx: index('volume_commits_volume_created_idx').on(t.volumeId, t.createdAt),
  // The commit.json retry scan, the purge scan and the row reaper each read a
  // small slice of an ever-growing table; without these they seq-scan it.
  jsonPendingIdx: index('volume_commits_json_pending_idx').on(t.createdAt).where(sql`${t.s3Written} = false`),
  expiredIdx: index('volume_commits_expired_idx').on(t.expiredAt).where(sql`${t.expiredAt} is not null and ${t.purgedAt} is null`),
  // The late-index reconciler (vol/lateIndex.ts): the few commits accepted
  // without their index. Built CONCURRENTLY by
  // migrations/2026-10-27-volume-commits-index-pending.sql (0157 carries the
  // snapshot only).
  indexPendingIdx: index('volume_commits_index_pending_idx').on(t.createdAt).where(sql`${t.indexSha} is null`),
  purgedIdx: index('volume_commits_purged_idx').on(t.purgedAt).where(sql`${t.purgedAt} is not null`),
  metaPendingIdx: index('volume_commits_meta_pending_idx').on(t.createdAt).where(sql`${t.metaFlushed} = false`),
  kindCk: check('volume_commits_kind_ck', sql`${t.kind} in ('init','fast','side','merge','api','restore','fork','import','orphan')`),
}));

// One redaction of a block volume's versions (vol/redact.ts): who asked, why,
// the plan the gateway host computed, and the outcome. state: running (the
// host computes or scrubs), cleaning (the versions are redacted in Postgres;
// the bucket writes and deletes are retried until they land), done, failed.
// One running or cleaning redaction per volume. Never holds file content:
// removed_paths are the paths the redacted versions added or changed.
export const volumeCommitRedactions = pgTable('volume_commit_redactions', {
  id: text('id').primaryKey(), // vrd_<ulid>
  orgId: text('org_id').notNull(),
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  state: text('state').notNull().default('running'),
  dryRun: boolean('dry_run').notNull().default(false),
  commits: jsonb('commits').$type<string[]>().notNull(),
  reason: text('reason').notNull(),
  apiKeyId: text('api_key_id'),
  userId: text('user_id'),
  commandId: text('command_id'),
  hostId: text('host_id'),
  plan: jsonb('plan').notNull().default({}),
  removedPaths: jsonb('removed_paths').$type<Array<{ commit_id: string; paths: string[] }>>().notNull().default([]),
  // While cleaning: the bucket work left (holder image.json bodies to put,
  // commit and sub_path image objects to delete). Emptied when done.
  pending: jsonb('pending').notNull().default({}),
  error: jsonb('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  volumeIdx: index('volume_commit_redactions_volume_idx').on(t.volumeId, t.createdAt),
  oneOpenUq: uniqueIndex('volume_commit_redactions_one_open_uq').on(t.volumeId).where(sql`${t.state} in ('running','cleaning')`),
  cleaningIdx: index('volume_commit_redactions_cleaning_idx').on(t.createdAt).where(sql`${t.state} = 'cleaning'`),
  stateCk: check('volume_commit_redactions_state_ck', sql`${t.state} in ('running','cleaning','done','failed')`),
}));

// Each commit's uploaded bytes (stats.uploadedBytes), one narrow row per commit
// that uploaded any, written by a trigger on volume_commits (0166). The
// stored-bytes measure sums a volume's uploads since its sweep
// (vol/service.ts growthSinceSweep); read from volume_commits that is one wide
// heap page per commit, here it is an index-only range.
export const volumeCommitUploads = pgTable('volume_commit_uploads', {
  commitId: text('commit_id').primaryKey().references(() => volumeCommits.id, { onDelete: 'cascade' }),
  volumeId: text('volume_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  uploadedBytes: bigint('uploaded_bytes', { mode: 'number' }).notNull(),
}, (t) => ({
  volCreatedIdx: index('volume_commit_uploads_volume_created_idx').on(t.volumeId, t.createdAt, t.uploadedBytes),
}));

// What a format 2 commit stored recipes for: the record the incremental sweep
// (vol/sweepIncremental.ts) needs, because a recipe stored again over other
// packs changes no map segment. One row per commit (or other writer), written
// by the writer once its recipes are stored; blocks is their shas, 32 bytes
// each, or NULL when the writer cannot list them (the volume is then walked
// whole). A commit with no row is treated the same. Rows are read once their
// commit is RECORD_SETTLE_MS old and can go after a trash window more.
export const volumeRecipeWrites = pgTable('volume_recipe_writes', {
  commitId: text('commit_id').primaryKey(),
  volumeId: text('volume_id').notNull(),
  orgId: text('org_id').notNull(),
  blocks: bytea('blocks'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  createdIdx: index('volume_recipe_writes_created_idx').on(t.createdAt),
}));

// Commit metadata the host sent inline with the commit (image.json, index.bin,
// map segments, index and ino pages), held until the same bytes are in S3
// and then until the bucket has shown them back twice (vol/meta.ts
// verifyHeldMeta): read and rehashed about 1 h and 24 h after the flush, and
// dropped 48 h after it. Readers fall back to it on an S3 miss (GET
// /internal/hosts/:id/vol/meta). Bodies are raw (never the codec envelope)
// and sha256(body) = sha, checked on the way in.
export const volumeCommitMeta = pgTable('volume_commit_meta', {
  commitId: text('commit_id').notNull().references(() => volumeCommits.id, { onDelete: 'cascade' }),
  volumeId: text('volume_id').notNull(),
  orgId: text('org_id').notNull(),
  kind: text('kind').notNull(), // image|index|maps|idx
  sha: text('sha').notNull(),
  body: bytea('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  // When the commit's flush was confirmed. NULL: not in S3 yet (the only
  // state before 0247, when rows were deleted at the flush).
  flushedAt: timestamp('flushed_at', { withTimezone: true }),
  // When verifyHeldMeta looks at the row next; NULL while unflushed.
  checkAt: timestamp('check_at', { withTimezone: true }),
  // Reads of the stored object that hashed right since the flush.
  checks: integer('checks').notNull().default(0),
  // The last time a check found the stored object missing or wrong (and
  // wrote the held bytes back). NULL: never.
  lostAt: timestamp('lost_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.commitId, t.kind, t.sha] }),
  orgKindShaIdx: index('volume_commit_meta_org_kind_sha_idx').on(t.orgId, t.kind, t.sha),
  checkIdx: index('volume_commit_meta_check_idx').on(t.checkAt).where(sql`${t.checkAt} is not null`),
  lostIdx: index('volume_commit_meta_lost_idx').on(t.lostAt).where(sql`${t.lostAt} is not null`),
  kindCk: check('volume_commit_meta_kind_ck', sql`${t.kind} in ('image','index','maps','idx')`),
}));

// Blocks of a fast-acked commit that are on the writer's NVMe and the L2 node
// but not yet in S3. Deleted when the host reports them flushed; lost_at is
// set when neither copy survived (the head was rewound to durable_seq).
export const volumePendingBlocks = pgTable('volume_pending_blocks', {
  commitId: text('commit_id').notNull(),
  sha: text('sha').notNull(),
  orgId: text('org_id').notNull(),
  volumeId: text('volume_id').notNull(),
  hostId: text('host_id').notNull(),
  l2Node: text('l2_node'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lostAt: timestamp('lost_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.commitId, t.sha] }),
  volumeIdx: index('volume_pending_blocks_volume_idx').on(t.volumeId).where(sql`${t.lostAt} is null`),
  hostShaIdx: index('volume_pending_blocks_host_sha_idx').on(t.hostId, t.sha),
  orgShaIdx: index('volume_pending_blocks_org_sha_idx').on(t.orgId, t.sha),
  lostIdx: index('volume_pending_blocks_lost_idx').on(t.lostAt).where(sql`${t.lostAt} is not null`),
}));

// The same records, one row per (commit, writer) instead of one per block:
// shas[i] went to L2 node nodes[i] (l2_node when nodes is null or nodes[i]
// is). A flush report takes its shas out of the array, and the row goes once
// none is left, so a commit costs one insert and one delete, not one of each
// per block across five btrees. Read through the volume_pending_rows view,
// which also carries the legacy per-block table until it is dropped.
export const volumePendingCommits = pgTable('volume_pending_commits', {
  commitId: text('commit_id').notNull(),
  hostId: text('host_id').notNull(),
  orgId: text('org_id').notNull(),
  volumeId: text('volume_id').notNull(),
  l2Node: text('l2_node'),
  shas: text('shas').array().notNull(),
  nodes: text('nodes').array(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lostAt: timestamp('lost_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.commitId, t.hostId] }),
  volumeIdx: index('volume_pending_commits_volume_idx').on(t.volumeId).where(sql`${t.lostAt} is null`),
  hostIdx: index('volume_pending_commits_host_idx').on(t.hostId).where(sql`${t.lostAt} is null`),
}));

// Retired: the format 2 chunk catalog before volume_chunk_refs. No code reads
// or writes it; a later migration drops it. It was: per org, the frame of a pack
// that holds a sample of the chunks (hooks, and one anchor per pack; the
// pack's footer names the rest), so a writer dedups a commit's chunks with
// one claim instead of a HEAD each. Only a hint: a recipe names its own packs, and GC
// follows recipes, never this table. 'pending': upload `owner` (a commit id)
// claimed the chunk and is storing it; 'stored': where it is. A row whose
// pack the sweep deleted is dropped with it, or by the next writer to find
// the pack gone.
export const volumeChunks = pgTable('volume_chunks', {
  orgId: text('org_id').notNull(),
  sha: text('sha').notNull(),
  state: text('state').notNull(), // pending | stored
  owner: text('owner').notNull(),
  rawLen: integer('raw_len').notNull(),
  packSha: text('pack_sha'),
  frameOff: bigint('frame_off', { mode: 'number' }),
  frameStored: integer('frame_stored'),
  frameRaw: integer('frame_raw'),
  frameAt: integer('frame_at'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.sha] }),
  packIdx: index('volume_chunks_pack_idx').on(t.orgId, t.packSha).where(sql`${t.packSha} is not null`),
  pendingIdx: index('volume_chunks_pending_idx').on(t.updatedAt).where(sql`${t.state} = 'pending'`),
  stateCk: check('volume_chunks_state_ck', sql`${t.state} in ('pending','stored')`),
}));

// The chunk catalog as it is written now (vol/chunks.ts): the same sample as
// volume_chunks, with binary shas and only what a stored ref needs. A report
// inserts into it and nothing updates it: a row is inserted once and deleted
// with its pack. volume_chunks is retired: no code reads or writes it, and a
// later migration drops it (docs/internal/chunk-catalog-refs.md).
export const volumeChunkRefs = pgTable('volume_chunk_refs', {
  orgId: text('org_id').notNull(),
  sha: bytea('sha').notNull(),
  packSha: bytea('pack_sha').notNull(),
  frameOff: bigint('frame_off', { mode: 'number' }).notNull(),
  frameStored: integer('frame_stored').notNull(),
  frameRaw: integer('frame_raw').notNull(),
  frameAt: integer('frame_at').notNull(),
  rawLen: integer('raw_len').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.sha] }),
  packIdx: index('volume_chunk_refs_pack_idx').on(t.orgId, t.packSha),
  shaLenCk: check('volume_chunk_refs_sha_len_ck', sql`octet_length(${t.sha}) = 32 and octet_length(${t.packSha}) = 32`),
}));

// Where the copy of volume_chunks' sample into volume_chunk_refs stood: one
// row, the next heap page to copy. The copy is retired; a later migration
// drops this table with volume_chunks.
export const volumeChunkCopy = pgTable('volume_chunk_copy', {
  id: integer('id').primaryKey(),
  nextPage: bigint('next_page', { mode: 'number' }).notNull().default(0),
  copied: bigint('copied', { mode: 'number' }).notNull().default(0),
  startedAt: timestamp('started_at', { withTimezone: true }).defaultNow().notNull(),
  doneAt: timestamp('done_at', { withTimezone: true }),
}, (t) => ({
  oneRowCk: check('volume_chunk_copy_one_row_ck', sql`${t.id} = 1`),
}));

export const volumeTags = pgTable('volume_tags', {
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  commitId: text('commit_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.volumeId, t.name] }),
  // The row reaper's NOT EXISTS and tag lookups by commit.
  commitIdx: index('volume_tags_commit_idx').on(t.commitId),
}));

// One row per (sandbox, mount path) attachment. sandbox_id has no FK on
// purpose: a mount whose final commit has not landed outlives its sandbox row.
export const volumeMounts = pgTable('volume_mounts', {
  id: text('id').primaryKey(),
  volumeId: text('volume_id').notNull().references(() => volumes.id),
  orgId: text('org_id').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),
  mountPath: text('mount_path').notNull(),
  subPath: text('sub_path').notNull().default(''),
  readOnly: boolean('read_only').notNull().default(false),
  // One writer, fenced like a root disk (docs/internal/ptxp-v2.md, the work
  // volume): while this mount is live no other mount of the volume exists,
  // its commits only fast-forward the head on its host and generation, and a
  // start waits for its last session's writes (vol/rootVolume.ts).
  exclusive: boolean('exclusive').notNull().default(false),
  // The flush level the control plane sent this mount's current generation
  // ('peer'; NULL: commit). A change to the volume's durability reaches a
  // running mount only at its next start, so reads report this, not the
  // setting (vol/mounts.ts mountDurability, recordOpenedDurability).
  openedDurability: text('opened_durability'),
  generation: integer('generation').notNull().default(1),
  baseCommitId: text('base_commit_id'),
  mountedCommitId: text('mounted_commit_id'),
  // A read-only mount opened at a tag or commit instead of the head: every
  // generation (start, resume, pull) serves this commit and never the head.
  pinnedCommitId: text('pinned_commit_id'),
  // Drive mode, a sub_path mount: a later head it shows as well, because no
  // change since mounted_commit_id reached its subtree (driveSync.ts
  // markSubCurrent). Only valid next to the mounted commit it was set beside:
  // every write of a different mounted commit clears it (clearSubCurrent).
  subCurrentCommitId: text('sub_current_commit_id'),
  // What the generation before the last re-point was given (vol/commits.ts
  // givenBase): a start writes the head into mounted/base before any host
  // has it, and a memory resume runs the older generation until its mounted
  // report lands. Kept from a re-point of a generation that was not itself a
  // pending re-point.
  prevGeneration: integer('prev_generation'),
  prevMountedCommitId: text('prev_mounted_commit_id'),
  prevBaseCommitId: text('prev_base_commit_id'),
  // The newest head (commit seq) a head read handed this mount's host: a
  // drive sync places copies from it even when it stops part way and
  // mounted_commit_id stays put (vol/commits.ts removed-copy filter).
  syncedHeadSeq: bigint('synced_head_seq', { mode: 'number' }),
  // The newest drive change-log row (seq) a log read handed this mount's
  // host: other mounts' versions it may hold before they reach head.
  driveLogReadSeq: bigint('drive_log_read_seq', { mode: 'number' }),
  // ptxp-v2 P1 work RPO (flags.vol_rpo_enabled): when the oldest write the
  // host holds for this mount and has not committed was made (NULL: every
  // write is saved, or the host does not report it). From the heartbeat's
  // volSave; root_disk.unsaved_age_s is now minus this.
  unsavedSince: timestamp('unsaved_since', { withTimezone: true }),
  // The host is slowing this mount's writes (its RPO backpressure).
  backpressure: boolean('backpressure').notNull().default(false),
  // An operator's override of this mount's bounded RPO (seconds, -1 off; NULL:
  // the configured target): sent live (volume.rpo) and on every open
  // (vol/mounts.ts volMountPayload). Migration 0172.
  rpoTargetOverrideS: integer('rpo_target_override_s'),
  // The two marks above as they stood for prev_generation: a re-point of a
  // confirmed row moves them here and starts the new generation's empty.
  prevSyncedHeadSeq: bigint('prev_synced_head_seq', { mode: 'number' }),
  prevDriveLogReadSeq: bigint('prev_drive_log_read_seq', { mode: 'number' }),
  // Node share (docs/internal/volume-node-share-plan.md). share_requested is
  // what the caller asked for ('node' | 'private'; NULL = never asked, which
  // reads as 'private'). share_effective is what the control plane decided
  // ('node' | 'private'; NULL = a mount from before the column), with
  // share_fallback_reason saying why a 'node' request runs private.
  // replica_id is the retired node share's replica, never set.
  shareRequested: text('share_requested'),
  shareEffective: text('share_effective'),
  replicaId: text('replica_id'),
  shareFallbackReason: text('share_fallback_reason'),
  lastCommitId: text('last_commit_id'),
  lastCommitAt: timestamp('last_commit_at', { withTimezone: true }),
  dirtyBytes: bigint('dirty_bytes', { mode: 'number' }).notNull().default(0),
  // What dated dirty_bytes and unsaved_since: generation * 2^32 + the host's
  // save sequence (vold MountStats.SaveSeq) of the sample. A commit writes
  // the figure it carries (hostApi CommitBody.saveAfter); a beat sampled
  // before that commit landed has a lower one and leaves the row alone.
  // NULL: no dated figure yet, any beat applies.
  dirtySeq: bigint('dirty_seq', { mode: 'number' }),
  state: text('state').notNull().default('pending'),
  deviceId: text('device_id'),
  serial: text('serial'),
  commandId: text('command_id'),
  error: text('error'),
  // Optional mounts (vol/optionalMounts.ts). `required` false: the caller
  // asked that this mount never fail its create or attach. A mount that
  // could not be prepared or attached is HELD by the control plane instead:
  // retry_at set, no host has a device for it, state 'pending' (it retries
  // with backoff) or 'failed' (deterministic; a new head or cap retries it).
  // error_code is the machine code of the last failure, error_detail its
  // extra fields (bytes and max_bytes for sub_path_too_large, the head it
  // failed at), attempts how many retries it took. All NULL / 0 / true on a
  // mount that never failed: a required mount behaves as before.
  required: boolean('required').notNull().default(true),
  errorCode: text('error_code'),
  errorDetail: jsonb('error_detail').$type<Record<string, unknown>>(),
  retryAt: timestamp('retry_at', { withTimezone: true }),
  attempts: integer('attempts').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  unmountedAt: timestamp('unmounted_at', { withTimezone: true }),
}, (t) => ({
  liveSbxPathUq: uniqueIndex('volume_mounts_live_sandbox_path_uq').on(t.sandboxId, t.mountPath).where(sql`${t.unmountedAt} is null`),
  volStateIdx: index('volume_mounts_volume_state_idx').on(t.volumeId, t.state),
  hostIdx: index('volume_mounts_host_idx').on(t.hostId).where(sql`${t.unmountedAt} is null`),
  endedIdx: index('volume_mounts_ended_idx').on(t.unmountedAt).where(sql`${t.unmountedAt} is not null`),
  // The unflushed gauge and alert, on every scrape.
  unflushedIdx: index('volume_mounts_unflushed_idx').on(t.updatedAt).where(sql`${t.state} = 'unflushed' and ${t.unmountedAt} is null`),
  stateCk: check('volume_mounts_state_ck', sql`${t.state} in ('pending','mounted','pulling','unmounting','unmounted','unflushed','parked','lost','failed')`),
}));

// The drive change log: per-file changes a writable drive mount appends after
// its commit is durable, so other mounts can apply them ahead of the block
// merge. Advisory only (the head stays authoritative); rows live 30 minutes.
export const volumeDriveLog = pgTable('volume_drive_log', {
  volumeId: text('volume_id').notNull(),
  seq: bigint('seq', { mode: 'number' }).notNull(),
  opId: text('op_id').notNull(),
  path: text('path').notNull(),
  op: text('op').notNull(), // put|del|mv|mkdir|rmdir
  commitId: text('commit_id').notNull(),
  imageSha: text('image_sha').notNull(),
  indexSha: text('index_sha').notNull(),
  commitSizeBytes: bigint('commit_size_bytes', { mode: 'number' }).notNull().default(0),
  vid: text('vid').notNull().default(''),
  // '' = the path did not exist in the writer's base.
  baseVid: text('base_vid').notNull().default(''),
  fileSize: bigint('file_size', { mode: 'number' }).notNull().default(0),
  // mv: the path the file moved from (path is where it moved to) and that
  // path's version in the writer's base.
  srcPath: text('src_path').notNull().default(''),
  srcBaseVid: text('src_base_vid').notNull().default(''),
  mountId: text('mount_id').notNull(),
  // The writer's sub_path ('' a whole-volume mount). path and src_path are
  // always volume-absolute; the writer's commit indexes them with this prefix
  // cut off, which is what a receiver looks them up by.
  commitSubPath: text('commit_sub_path').notNull().default(''),
  contested: boolean('contested').notNull().default(false),
  // Inline entries (a small file's put, a new folder's mkdir): {mode, uid,
  // gid, mtimeNs (a decimal string), holes}, and a put's bytes (at most
  // 64 KiB). A receiver applies such a row without the writer's commit.
  // NULL: it reads the commit.
  inlineMeta: jsonb('inline_meta'),
  inlineData: bytea('inline_data'),
  // The sequencer stream (P3, vol/seqStream.ts). A stream row has no commit
  // (commit_id ''): a node replica handed the change over as it happened,
  // under a version of its own (vid). A commit row whose change is exactly a
  // stream row its writer appended before (same bytes and metadata) names
  // that row's vid here: the two are one version, so a receiver that applied
  // the stream row only relabels it. '' otherwise.
  streamVid: text('stream_vid').notNull().default(''),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.volumeId, t.seq] }),
  opUq: uniqueIndex('volume_drive_log_op_uq').on(t.volumeId, t.opId),
  pathIdx: index('volume_drive_log_path_idx').on(t.volumeId, t.path, t.seq),
  srcIdx: index('volume_drive_log_src_idx').on(t.volumeId, t.srcPath).where(sql`${t.srcPath} <> ''`),
  createdIdx: index('volume_drive_log_created_idx').on(t.createdAt),
  opCk: check('volume_drive_log_op_ck', sql`${t.op} in ('put','del','mv','mkdir','rmdir')`),
}));

// A writer's promise that blocks it is uploading will be referenced by
// commit_id. The block sweep never reclaims an object younger than the oldest
// active intent of its org.
export const volumeCommitIntents = pgTable('volume_commit_intents', {
  id: text('id').primaryKey(),
  volumeId: text('volume_id').notNull(),
  orgId: text('org_id').notNull(),
  hostId: text('host_id').notNull(),
  mountId: text('mount_id'),
  commitId: text('commit_id').notNull(),
  baseCommitId: text('base_commit_id'),
  state: text('state').notNull().default('active'), // active|done|released|expired
  // Bytes an upload plan will add, reserved against the stored-bytes budget
  // while the intent is active (the blocks sit in S3 before any commit).
  pendingBytes: bigint('pending_bytes', { mode: 'number' }).notNull().default(0),
  // The gateway's upload id for an upload plan: its block PUTs and commit go
  // to host_id, the gateway that holds the plan.
  uploadId: text('upload_id'),
  // An upload plan's on_behalf_of and message, given when it was planned:
  // its commit records them unless the commit call names its own.
  onBehalfOf: jsonb('on_behalf_of').$type<{ kind: string; id: string; label: string }>(),
  message: text('message'),
  // An upload plan's base_id check (vol/files.ts commitUpload): 'bound', the
  // plan named base_id and its commit lands only on that commit, on the head;
  // 'head_moved', it was released because the head was not its base, and
  // every later commit call answers 409 head_moved. NULL: no base_id, and
  // every intent before 0240.
  baseCheck: text('base_check').$type<'bound' | 'head_moved'>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  uploadIdx: index('volume_commit_intents_upload_idx').on(t.uploadId).where(sql`${t.uploadId} is not null`),
  // The stored-bytes budget sums the bytes plans and writes have reserved.
  pendingIdx: index('volume_commit_intents_pending_idx').on(t.orgId, t.volumeId).where(sql`${t.pendingBytes} > 0`),
  orgActiveIdx: index('volume_commit_intents_org_active_idx').on(t.orgId, t.createdAt).where(sql`${t.state} = 'active'`),
  // Upload plans that ended without a commit hold their reservation for 48 h:
  // the budget reads that window, not every finished intent of the org.
  uploadHeldIdx: index('volume_commit_intents_upload_held_idx').on(t.orgId, sql`COALESCE(${t.finishedAt}, ${t.leaseExpiresAt})`)
    .where(sql`${t.uploadId} is not null and ${t.state} <> 'done' and ${t.pendingBytes} > 0`),
  commitIdx: index('volume_commit_intents_commit_idx').on(t.commitId),
  finishedIdx: index('volume_commit_intents_finished_idx').on(t.finishedAt).where(sql`${t.state} <> 'active'`),
  stateCk: check('volume_commit_intents_state_ck', sql`${t.state} in ('active','done','released','expired')`),
}));

// Sum of unique_bytes over each org's live v1 volumes (driver vold, not
// deleted, not a root volume), kept by statement triggers on volumes (0124):
// the stored-bytes budget reads one row instead of summing the org under its
// per-org lock on every file write.
export const volumeOrgUsage = pgTable('volume_org_usage', {
  orgId: text('org_id').primaryKey(),
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull().default(0),
});

// FIFO of side commits waiting to be folded into the head, one actor per volume.
export const volumeMergeJobs = pgTable('volume_merge_jobs', {
  id: text('id').primaryKey(),
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  seq: bigserial('seq', { mode: 'number' }).notNull(),
  sideCommitId: text('side_commit_id').notNull().unique(),
  subPath: text('sub_path').notNull().default(''),
  state: text('state').notNull().default('pending'), // pending|running|done|failed
  commandId: text('command_id'),
  resultCommitId: text('result_commit_id'),
  // Failures the gateway attributed to THIS job. At MERGE_MAX_ATTEMPTS the job
  // is parked as failed (kept pinned, alerted on, retryable by an admin).
  attempts: integer('attempts').notNull().default(0),
  // Failed dispatches this job took part in without being blamed (an outage,
  // a lost gateway, a batch-wide error). Drives the backoff and the batch
  // size: a batch that keeps failing is halved until the culprit runs alone.
  failures: integer('failures').notNull().default(0),
  // Not dispatched before this (retry backoff). Persisted so a CP restart or
  // the minute reaper cannot retry early.
  notBefore: timestamp('not_before', { withTimezone: true }),
  // A parked job whose mount committed the same changes again: not data at
  // risk any more (no alert, no pin), and never retried.
  supersededAt: timestamp('superseded_at', { withTimezone: true }),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
}, (t) => ({
  volPendingIdx: index('volume_merge_jobs_volume_pending_idx').on(t.volumeId, t.seq).where(sql`${t.state} in ('pending','running')`),
  finishedIdx: index('volume_merge_jobs_finished_idx').on(t.finishedAt).where(sql`${t.state} in ('done','failed')`),
  // Parked jobs still at risk: the gauge, the alert and the supersede update.
  failedIdx: index('volume_merge_jobs_failed_idx').on(t.volumeId).where(sql`${t.state} = 'failed' and ${t.supersededAt} is null`),
  stateCk: check('volume_merge_jobs_state_ck', sql`${t.state} in ('pending','running','done','failed')`),
}));

// Derived sub_path images, one per (commit, sub_path), built by the gateway.
// Rows are the GC's record of which derived roots are live.
export const volumeSubimages = pgTable('volume_subimages', {
  volumeId: text('volume_id').notNull().references(() => volumes.id, { onDelete: 'cascade' }),
  commitId: text('commit_id').notNull(),
  subPath: text('sub_path').notNull(),
  imageSha: text('image_sha').notNull(),
  indexSha: text('index_sha').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  contentBytes: bigint('content_bytes', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.volumeId, t.commitId, t.subPath] }) }));

export const snapshots = pgTable('snapshots', {
  id: text('id').primaryKey(),
  sandboxId: text('sandbox_id').notNull().references(() => sandboxes.id, { onDelete: 'cascade' }),
  manifestKey: text('manifest_key').notNull(),
  manifestSignature: text('manifest_signature').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull(),
  // 'user' = taken by POST /v1/sandboxes/:id/snapshot and billed as snapshot
  // storage (snapshotMetering.ts). NULL = a fork's source snapshot or a row
  // from before the column; never billed.
  kind: text('kind'),
  // Snapshot storage is settled up to here. NULL = nothing settled yet, so the
  // next settlement starts at created_at.
  billedThrough: timestamp('billed_through', { withTimezone: true }),
  // A user snapshot that outlives its sandbox (an org's durableSnapshots,
  // snapshotsDurable.ts): deleting the sandbox keeps its dir on the host and
  // its storage billed until the snapshot itself is deleted, and new sandboxes
  // can be created from it (POST /v1/sandboxes/from-snapshot). False for every
  // row before the column and for every org without the setting.
  durable: boolean('durable').notNull().default(false),
  // The host whose disk holds the snapshot (snapshots/<sandbox>/<id>). The
  // sandbox's own host_id moves when it resumes elsewhere; the snapshot does
  // not. NULL for rows before the column: their sandbox's host is the guess.
  hostId: text('host_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  sbxIdx: index('snapshots_sandbox_idx').on(t.sandboxId, t.createdAt),
  // The settlement sweep reads billed snapshots only. created_at never
  // changes, so a settlement's billed_through update stays HOT.
  userIdx: index('snapshots_user_created_idx').on(t.createdAt).where(sql`${t.kind} = 'user'`),
}));

export const auditEvents = pgTable('audit_events', {
  id: text('id').primaryKey(),
  orgId: text('org_id').references(() => bauthOrganization.id),
  apiKeyId: text('api_key_id'),
  action: text('action').notNull(),
  resourceType: text('resource_type'),
  resourceId: text('resource_id'),
  metadata: jsonb('metadata').default({}),
  ip: text('ip'),
  // Actor attribution + outcome, nullable — rows written before these columns
  // existed (and rows from context-free producers like the Stripe webhook)
  // legitimately have no value. Readers must treat NULL status as 'ok'.
  actorUserId: text('actor_user_id'),
  actorType: text('actor_type'),   // user | api_key | admin_token | system
  status: text('status'),          // ok | denied | error
  source: text('source'),          // web | sdk | cli | mcp
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('audit_org_time_idx').on(t.orgId, t.createdAt),
  // Back-ported from prod (migrations/*.sql): global recent-events scan.
  createdIdx: index('audit_created_idx').on(t.createdAt.desc().nullsFirst()),
}));

// Per-host event timeline. Single source of truth for "what happened on
// this host / to this sandbox", written non-blockingly from every CP-side
// failure point. NOT a general logging stream — only structured events
// that an operator can act on (failed_start, ch_died, self_test_fail,
// phantom_reap, disk_pressure_archive, warm_pool_fail, invm_unreachable).
// Retention via the reconciler: rows older than PT_HOST_EVENTS_RETENTION_DAYS
// (default 7) are purged each cycle. Cost: ~14 MB at 10k events/day.
// Each running cell's celld /state, as its host last read it (host-agent
// cellstate.go). One row per cell, replaced by every report, and gone once the
// host stops reporting the cell. The admin Workers view reads it (cellStates.ts).
export const cellStates = pgTable('cell_states', {
  sandboxId:  text('sandbox_id').primaryKey(),
  hostId:     text('host_id').notNull(),
  ok:         boolean('ok').notNull(),
  error:      text('error'),
  state:      jsonb('state'),
  reportedAt: timestamp('reported_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  hostIdx: index('cell_states_host_idx').on(t.hostId),
}));

export const hostEvents = pgTable('host_events', {
  id:         text('id').primaryKey(),
  ts:         timestamp('ts', { withTimezone: true }).defaultNow().notNull(),
  hostId:     text('host_id').notNull(),
  sandboxId:  text('sandbox_id'),
  kind:       text('kind').notNull(),
  severity:   text('severity').notNull(),
  message:    text('message').notNull(),
  context:    jsonb('context'),
}, (t) => ({
  hostTimeIdx:    index('host_events_host_time_idx').on(t.hostId, t.ts),
  sbxTimeIdx:     index('host_events_sbx_time_idx').on(t.sandboxId, t.ts),
  kindTimeIdx:    index('host_events_kind_time_idx').on(t.kind, t.ts),
}));

// Where each host's CAS chunks were served from (L1 local disk, L2 regional
// cache, S3 origin, trash) plus L2 request outcomes, from the host-agent's
// cumulative `casTierTotals` heartbeat block. The cursor keeps the last
// cumulative values per host so each beat adds only its increase to the
// hourly row; a new agentInstanceId or a counter going backwards is a restart
// and the reported value is taken as the increase. Chunk-source columns count
// chunk slots; l2_*/s3_* attempt columns count real requests (L2 hits =
// attempts - misses - timeouts - errors). Hourly rows are purged by the
// reconciler after PT_CAS_TIER_STATS_RETENTION_DAYS (default 30).
export const hostCasTierCursor = pgTable('host_cas_tier_cursor', {
  hostId: text('host_id').primaryKey().references(() => hosts.id, { onDelete: 'cascade' }),
  agentInstanceId: text('agent_instance_id').notNull(),
  materializes: bigint('materializes', { mode: 'number' }).notNull().default(0),
  l1: bigint('l1', { mode: 'number' }).notNull().default(0),
  l2: bigint('l2', { mode: 'number' }).notNull().default(0),
  s3: bigint('s3', { mode: 'number' }).notNull().default(0),
  trash: bigint('trash', { mode: 'number' }).notNull().default(0),
  zeroed: bigint('zeroed', { mode: 'number' }).notNull().default(0),
  l2Attempts: bigint('l2_attempts', { mode: 'number' }).notNull().default(0),
  l2Misses: bigint('l2_misses', { mode: 'number' }).notNull().default(0),
  l2Timeouts: bigint('l2_timeouts', { mode: 'number' }).notNull().default(0),
  l2Errors: bigint('l2_errors', { mode: 'number' }).notNull().default(0),
  s3Attempts: bigint('s3_attempts', { mode: 'number' }).notNull().default(0),
  s3Errors: bigint('s3_errors', { mode: 'number' }).notNull().default(0),
  bytesL2: bigint('bytes_l2', { mode: 'number' }).notNull().default(0),
  bytesS3: bigint('bytes_s3', { mode: 'number' }).notNull().default(0),
  bytesTrash: bigint('bytes_trash', { mode: 'number' }).notNull().default(0),
  l2Template: bigint('l2_template', { mode: 'number' }).notNull().default(0),
  s3Template: bigint('s3_template', { mode: 'number' }).notNull().default(0),
  l2SnapMem: bigint('l2_snap_mem', { mode: 'number' }).notNull().default(0),
  s3SnapMem: bigint('s3_snap_mem', { mode: 'number' }).notNull().default(0),
  l2SnapRootfs: bigint('l2_snap_rootfs', { mode: 'number' }).notNull().default(0),
  s3SnapRootfs: bigint('s3_snap_rootfs', { mode: 'number' }).notNull().default(0),
  s3Create: bigint('s3_create', { mode: 'number' }).notNull().default(0),
  s3Resume: bigint('s3_resume', { mode: 'number' }).notNull().default(0),
  s3Fetch: bigint('s3_fetch', { mode: 'number' }).notNull().default(0),
  s3Prewarm: bigint('s3_prewarm', { mode: 'number' }).notNull().default(0),
  s3Warm: bigint('s3_warm', { mode: 'number' }).notNull().default(0),
  s3Other: bigint('s3_other', { mode: 'number' }).notNull().default(0),
  s3SnapUnder1d: bigint('s3_snap_under_1d', { mode: 'number' }).notNull().default(0),
  s3Snap1To3d: bigint('s3_snap_1_to_3d', { mode: 'number' }).notNull().default(0),
  s3SnapOver3d: bigint('s3_snap_over_3d', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const hostCasTierHourly = pgTable('host_cas_tier_hourly', {
  hostId: text('host_id').notNull().references(() => hosts.id, { onDelete: 'cascade' }),
  hour: timestamp('hour', { withTimezone: true }).notNull(),
  materializes: bigint('materializes', { mode: 'number' }).notNull().default(0),
  l1: bigint('l1', { mode: 'number' }).notNull().default(0),
  l2: bigint('l2', { mode: 'number' }).notNull().default(0),
  s3: bigint('s3', { mode: 'number' }).notNull().default(0),
  trash: bigint('trash', { mode: 'number' }).notNull().default(0),
  zeroed: bigint('zeroed', { mode: 'number' }).notNull().default(0),
  l2Attempts: bigint('l2_attempts', { mode: 'number' }).notNull().default(0),
  l2Misses: bigint('l2_misses', { mode: 'number' }).notNull().default(0),
  l2Timeouts: bigint('l2_timeouts', { mode: 'number' }).notNull().default(0),
  l2Errors: bigint('l2_errors', { mode: 'number' }).notNull().default(0),
  s3Attempts: bigint('s3_attempts', { mode: 'number' }).notNull().default(0),
  s3Errors: bigint('s3_errors', { mode: 'number' }).notNull().default(0),
  bytesL2: bigint('bytes_l2', { mode: 'number' }).notNull().default(0),
  bytesS3: bigint('bytes_s3', { mode: 'number' }).notNull().default(0),
  bytesTrash: bigint('bytes_trash', { mode: 'number' }).notNull().default(0),
  l2Template: bigint('l2_template', { mode: 'number' }).notNull().default(0),
  s3Template: bigint('s3_template', { mode: 'number' }).notNull().default(0),
  l2SnapMem: bigint('l2_snap_mem', { mode: 'number' }).notNull().default(0),
  s3SnapMem: bigint('s3_snap_mem', { mode: 'number' }).notNull().default(0),
  l2SnapRootfs: bigint('l2_snap_rootfs', { mode: 'number' }).notNull().default(0),
  s3SnapRootfs: bigint('s3_snap_rootfs', { mode: 'number' }).notNull().default(0),
  s3Create: bigint('s3_create', { mode: 'number' }).notNull().default(0),
  s3Resume: bigint('s3_resume', { mode: 'number' }).notNull().default(0),
  s3Fetch: bigint('s3_fetch', { mode: 'number' }).notNull().default(0),
  s3Prewarm: bigint('s3_prewarm', { mode: 'number' }).notNull().default(0),
  s3Warm: bigint('s3_warm', { mode: 'number' }).notNull().default(0),
  s3Other: bigint('s3_other', { mode: 'number' }).notNull().default(0),
  s3SnapUnder1d: bigint('s3_snap_under_1d', { mode: 'number' }).notNull().default(0),
  s3Snap1To3d: bigint('s3_snap_1_to_3d', { mode: 'number' }).notNull().default(0),
  s3SnapOver3d: bigint('s3_snap_over_3d', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.hostId, t.hour] }),
  hourIdx: index('host_cas_tier_hourly_hour_idx').on(t.hour),
}));

// Network egress per sandbox (egressMetering.ts). The host-agent reports a
// CUMULATIVE byte counter per (sandbox, epoch); an epoch is one counter's life
// on one host, so a restart or a move starts a new epoch at 0. The cursor keeps
// the last applied value so each report adds only its increase. The host that
// first reports an epoch owns it: the same epoch from another host is ignored.
// No foreign keys: a final flush can arrive after the sandbox row is gone, and
// unsettled bytes must outlive it.
// Cron schedules of one sandbox (POST /v1/sandboxes/:id/schedules,
// sandboxSchedules.ts, flags.sandbox_schedules). At each due minute the runner
// starts the sandbox if it is stopped, runs `cmd` as a managed process with a
// deadline of timeout_s, and stops the sandbox again once the process exits if
// the run was what started it (stop_after). run_handle is the process the
// current run owns ('pending' between the claim and the start); a due minute
// that finds the last run still going is skipped, not queued. lease_until keeps
// two control-plane instances off the same row while one calls the guest.
export const sandboxSchedules = pgTable('sandbox_schedules', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  cron: text('cron').notNull(),
  cmd: jsonb('cmd').$type<string[]>().notNull(),
  timeoutS: integer('timeout_s').notNull().default(3600),
  stopAfter: boolean('stop_after').notNull().default(true),
  enabled: boolean('enabled').notNull().default(true),
  nextRunAt: timestamp('next_run_at', { withTimezone: true }).notNull(),
  leaseUntil: timestamp('lease_until', { withTimezone: true }),
  runHandle: text('run_handle'),
  runStartedAt: timestamp('run_started_at', { withTimezone: true }),
  runResumed: boolean('run_resumed').notNull().default(false),
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
  lastStatus: text('last_status'),
  lastExitCode: integer('last_exit_code'),
  lastDurationMs: integer('last_duration_ms'),
  lastError: text('last_error'),
  createdBy: text('created_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  dueIdx: index('sandbox_schedules_due_idx').on(t.nextRunAt).where(sql`${t.enabled} AND ${t.deletedAt} IS NULL`),
  runningIdx: index('sandbox_schedules_running_idx').on(t.runStartedAt).where(sql`${t.runHandle} IS NOT NULL`),
  sandboxIdx: index('sandbox_schedules_sandbox_idx').on(t.sandboxId).where(sql`${t.deletedAt} IS NULL`),
}));

export const sandboxEgressCursor = pgTable('sandbox_egress_cursor', {
  sandboxId: text('sandbox_id').notNull(),
  epoch: text('epoch').notNull(),
  hostId: text('host_id').notNull(),
  lastBytes: bigint('last_bytes', { mode: 'number' }).notNull().default(0),
  // Residential proxy bytes (residentialProxy.ts). Reported under their own
  // epoch, so on any one cursor row at most one of the two counters moves.
  residentialLastBytes: bigint('residential_last_bytes', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.sandboxId, t.epoch] }),
}));

// Applied egress increases, one row per sandbox per hour of receipt. The
// settlement sweep bills bytes - settled_bytes and moves settled_bytes up in
// the same transaction, so a row is billed once however often it is swept.
export const sandboxEgressHourly = pgTable('sandbox_egress_hourly', {
  sandboxId: text('sandbox_id').notNull(),
  hour: timestamp('hour', { withTimezone: true }).notNull(),
  orgId: text('org_id').notNull(),
  userId: text('user_id'),
  bytes: bigint('bytes', { mode: 'number' }).notNull().default(0),
  settledBytes: bigint('settled_bytes', { mode: 'number' }).notNull().default(0),
  residentialBytes: bigint('residential_bytes', { mode: 'number' }).notNull().default(0),
  residentialSettledBytes: bigint('residential_settled_bytes', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.sandboxId, t.hour] }),
  hourIdx: index('sandbox_egress_hourly_hour_idx').on(t.hour),
}));

export const billingRequestWatermarks = pgTable('billing_request_watermarks', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  userId: text('user_id'),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  unitPriceMicros: bigint('unit_price_micros', { mode: 'number' }).notNull(),
  rowsEnabled: boolean('rows_enabled').notNull(),
  accumulatorsEnabled: boolean('accumulators_enabled'),
  enforced: boolean('enforced'),
  quantity: bigint('quantity', { mode: 'number' }).notNull(),
}, t => ({
  orgTs: index('billing_request_watermarks_org_ts').on(t.orgId, t.ts),
  // billing_request_watermarks_native_ts is hand-applied from migrations/2026-09-16-request-watermarks-time-index.sql:
  // this hot table needs CONCURRENTLY, which cannot run in the transactional drizzle lane.
  nonnegativePrice: check('billing_request_watermarks_unit_price_micros_check', sql`${t.unitPriceMicros} >= 0`),
  nonnegativeQuantity: check('billing_request_watermarks_quantity_check', sql`${t.quantity} >= 0`),
}));

// Crash journal for the in-memory request meter (requestMeter.ts). Each control
// plane upserts, every REQUEST_JOURNAL_MS, the cumulative count every unsettled
// stream has served; a row its writer stopped refreshing and that is still ahead
// of its receipt is settled by any control plane up to `quantity`. Small: a row
// is deleted once its receipt has caught up.
export const billingRequestJournal = pgTable('billing_request_journal', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull(),
  sandboxId: text('sandbox_id').notNull(),
  userId: text('user_id'),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  unitPriceMicros: bigint('unit_price_micros', { mode: 'number' }).notNull(),
  rowsEnabled: boolean('rows_enabled').notNull(),
  accumulatorsEnabled: boolean('accumulators_enabled').notNull(),
  enforced: boolean('enforced').notNull(),
  quantity: bigint('quantity', { mode: 'number' }).notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const billingEvents = pgTable('billing_events', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  sandboxId: text('sandbox_id'),
  // Which user the cost is attributed to — copied from sandboxes.created_by at
  // emit time. Nullable (system-created VMs, or pre-existing sandboxes created
  // before this column existed). Powers the per-user spend roll-up.
  userId: text('user_id'),
  eventType: text('event_type').notNull(),
  sizeClass: text('size_class'),
  storageTier: text('storage_tier'),
  quantity: bigint('quantity', { mode: 'number' }).notNull(),
  unitPriceMicros: bigint('unit_price_micros', { mode: 'number' }).notNull(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
}, (t) => ({
  orgTsIdx: index('bill_org_ts_idx').on(t.orgId, t.ts),
  // Per-user usage roll-up (userSpendLimits.ts): SUM over (org_id, user_id, ts).
  userTsIdx: index('bill_user_ts_idx').on(t.userId, t.ts),
  // Per-sandbox usage roll-up (GET /v1/sandboxes/:id/usage). Without this the
  // single-sandbox aggregate would ride the (org_id, ts) index and filter
  // sandbox_id in a heap recheck.
  sbxTsIdx: index('bill_sbx_ts_idx').on(t.sandboxId, t.ts),
  // Back-ported from prod (migrations/*.sql): global recent-events scan.
  tsIdx: index('billing_ts_idx').on(t.ts.desc().nullsFirst()),
}));

// ── Prepaid credits / Stripe billing ─────────────────────────────────────
// The org (bauth_organization) is the billable entity. An org buys credit
// packs via Stripe Checkout; credits are a micro-dollar balance the 60s usage
// sampler (billing.ts) draws down. All amounts are µ$ (micro-dollars), the
// SAME unit billing_events already emits — no conversions anywhere.

// One Stripe customer per org. Created lazily on first checkout.
//
// FINANCIAL-RETENTION RULE (applies to this table, credit_accounts,
// credit_ledger, billing_orders, topup_attempts): org_id is NO ACTION, never
// CASCADE. These rows ARE the accounting record — balance reconstruction,
// purchase/refund/dispute history, and the grant-dedup keys all live here, so a
// hard org DELETE must FAIL LOUDLY rather than silently erase them. billing_events
// already behaved this way; the money tables used to cascade, which meant deleting
// a never-spawned org destroyed its purchase history AND let a late Stripe retry
// hit FK 23503 (classified permanent → 200 → paid, never credited). Orgs are
// soft-deleted instead; see orgTombstones below.
export const billingCustomers = pgTable('billing_customers', {
  orgId:            text('org_id').primaryKey().references(() => bauthOrganization.id),
  stripeCustomerId: text('stripe_customer_id').notNull().unique('billing_customers_stripe_customer_id_key'),
  email:            text('email'),
  createdAt:        timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// The org's live credit balance (µ$). Absent row == zero balance.
export const creditAccounts = pgTable('credit_accounts', {
  orgId:                    text('org_id').primaryKey().references(() => bauthOrganization.id),
  balanceMicros:            bigint('balance_micros', { mode: 'number' }).notNull().default(0),
  // ── auto top-up (autoTopup.ts) ───────────────────────────────────────────
  // TOP-UP-TO-TARGET semantics, deliberately not "add a fixed amount": the
  // sweep charges whatever it takes to bring the balance UP TO
  // (threshold + amount), so a balance far below the threshold cannot leave the
  // account still-below-threshold and re-fire forever. `amount > threshold`
  // does NOT prevent that loop (balance −$100, threshold $500, amount $501 →
  // new balance $401, still below → recharge again).
  autoTopupEnabled:         boolean('auto_topup_enabled').notNull().default(false),
  autoTopupThresholdMicros: bigint('auto_topup_threshold_micros', { mode: 'number' }),
  autoTopupAmountMicros:    bigint('auto_topup_amount_micros', { mode: 'number' }),
  // Which saved card the off-session charge uses. NULL = no card on file, so
  // auto top-up is configured-but-inert and the UI must say so.
  autoTopupPaymentMethodId: text('auto_topup_payment_method_id'),
  // Circuit breaker. Set when Stripe returns a hard decline or requires_action
  // (SCA needs the customer back ON-session, which a sweep can never do), so we
  // stop retrying a card that will keep failing. Cleared when the customer
  // completes recovery or replaces the card.
  autoTopupSuspendedAt:     timestamp('auto_topup_suspended_at', { withTimezone: true }),
  autoTopupSuspendedReason: text('auto_topup_suspended_reason'),
  // ── per-org spend limits (spendLimits.ts) ────────────────────────────────
  // Both nullable: NULL = unset (no cap / no alert). Periods are calendar-month
  // UTC; the *_micros caps are absolute spend-this-period thresholds, NOT
  // balances. usageLimitMicros is the HARD cap (over it, spend-increasing API
  // calls 402); usageAlertMicros is a single SOFT informational threshold.
  usageLimitMicros:         bigint('usage_limit_micros', { mode: 'number' }),
  usageAlertMicros:         bigint('usage_alert_micros', { mode: 'number' }),
  // Anchor of the current spend period (1st of month, UTC). When it falls
  // behind the current month, the sampler advances it and clears the alert
  // dedup state below so a fresh period starts un-alerted.
  periodStart:              timestamp('period_start', { withTimezone: true }),
  // Dedup state, reset each period. alertedMask is a bitfield of which limit
  // thresholds already emailed: 1=50% 2=80% 4=90% 8=100%. alertNotified covers
  // the single soft usage-alert email.
  alertedMask:              integer('alerted_mask').notNull().default(0),
  alertNotified:            boolean('alert_notified').notNull().default(false),
  // When the balance last crossed below zero (NULL while >= 0). Maintained by
  // bumpBalance on every balance write; the reconciler's negative-balance
  // reaper stops an org's running sandboxes once this is older than
  // billing.negative_grace_minutes. Cleared the moment the balance recovers.
  negativeSince:            timestamp('negative_since', { withTimezone: true }),
  updatedAt:                timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Per-user spend caps within an org (userSpendLimits.ts). Mirrors the per-org
// limit columns on credit_accounts, keyed by (org_id, user_id). A row exists
// only for users an owner/admin has capped; absence == no cap (fail-open, never
// blocked). Hard cap only (block at the gate); same calendar-month-UTC period as
// the org limit. Per-member caps are validated at set-time so their sum can't
// exceed the org's usage_limit_micros.
export const userSpendLimits = pgTable('user_spend_limits', {
  orgId:            text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  userId:           text('user_id').notNull(),
  // HARD cap in µ$: spend-increasing API calls 402 once this period's attributed
  // spend reaches it. NULL row shouldn't exist (we delete on clear), but treat
  // NULL as "no cap" defensively.
  usageLimitMicros: bigint('usage_limit_micros', { mode: 'number' }),
  // Period anchor + alert dedup, identical semantics to credit_accounts.
  periodStart:      timestamp('period_start', { withTimezone: true }),
  alertedMask:      integer('alerted_mask').notNull().default(0),
  updatedAt:        timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.userId] }),
  // Sampler sweep + per-org listing both scan by org.
  orgIdx: index('user_spend_limits_org_idx').on(t.orgId),
}));

// Append-only credit ledger: one row per balance change. amount_micros is
// SIGNED (+ grant / − usage). balance_after_micros snapshots the running
// balance for audit.
//
// TWO dedup keys, both UNIQUE, both load-bearing:
//   - stripe_event_id — the ORIGINAL guard, kept because rows written by the
//     pre-adjustment code used it (including the synthetic `trial:<orgId>` key).
//     Still written for Stripe-driven rows so a redelivery of an event granted by
//     the old code path continues to dedup.
//   - idempotency_key — the BUSINESS key used by applyCreditAdjustment: every
//     write names the thing it is paying for (`evt:<id>`, `refund:<id>`,
//     `dispute:<id>:withdrawn`, `topup:<attemptId>`, `legacy-trial:<org>:v1`,
//     `admin:<ulid>`). This is what makes a manual grant or a clawback replay
//     safe — plain addCredits() without a key was NOT idempotent.
// NEVER purge this table. Retention here is the accounting record (see the
// FINANCIAL-RETENTION RULE above); only raw billing_events may be rolled up and
// expired, and only once reconciliation exists.
export const creditLedger = pgTable('credit_ledger', {
  id:                 text('id').primaryKey(),
  orgId:              text('org_id').notNull().references(() => bauthOrganization.id),
  amountMicros:       bigint('amount_micros', { mode: 'number' }).notNull(),
  balanceAfterMicros: bigint('balance_after_micros', { mode: 'number' }).notNull(),
  // 'purchase'|'usage'|'grant'|'refund'|'dispute'|'topup'|'admin_adjustment'|'promotion'
  // Explicit and REQUIRED: a refund clawback or an admin correction must never
  // masquerade as sandbox consumption (the old useCredits() hard-coded 'usage').
  type:               text('type').notNull(),
  description:        text('description'),
  stripeEventId:      text('stripe_event_id').unique('credit_ledger_stripe_event_id_key'),
  idempotencyKey:     text('idempotency_key').unique('credit_ledger_idempotency_key_key'),
  // Actual CASH that moved through Stripe for this row, in CENTS (Stripe's unit),
  // signed the same direction as amount_micros. This is deliberately NOT the
  // credit granted: a $50 pack that grants $60 of wallet credit is +5000 cash,
  // not +6000, so tier qualification counts real money paid, not bonus credit.
  // NULL for rows that moved no cash (trial, promotion, admin_adjustment, usage)
  // and for historical rows a backfill could not reconstruct; readers treat NULL
  // as 0, which under-counts (safe: an org qualifies later, never wrongly early).
  cashDeltaCents:     integer('cash_delta_cents'),
  // WHO and WHY. Required for admin_adjustment (enforced in applyCreditAdjustment,
  // not by the column, so historical rows stay valid).
  actorId:            text('actor_id'),
  actorType:          text('actor_type'),   // 'system' | 'admin' | 'stripe' | 'user'
  reason:             text('reason'),
  // Immutable external reference: the Stripe object this row answers for
  // (pi_…, re_…, dp_…, cs_…). Lets a human reconcile a balance against Stripe
  // without guessing from the description.
  externalRef:        text('external_ref'),
  metadata:           jsonb('metadata').$type<Record<string, unknown>>().default({}),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('credit_ledger_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
  // Reconciliation lookups: "what did we already do about this Stripe object".
  extRefIdx: index('credit_ledger_ext_ref_idx').on(t.externalRef),
  // NOTE: credit_ledger_payments_idx (the admin payments list's scan index) is
  // deliberately NOT declared here. credit_ledger is a hot table, and a plain
  // CREATE INDEX inside the transactional migrator blocks writers for the whole
  // build — so like every other index on this table it lives in
  // apps/api/migrations/ and is built CONCURRENTLY outside a transaction.
  // See 2026-07-27-credit-ledger-payments-index.sql. Likewise
  // credit_ledger_clawback_org_idx (refund/dispute rows per org, the payments
  // list's clawback lateral): 2026-11-09-credit-ledger-clawback-index.sql.
}));

// DEPRECATED — no longer written to. Used to be a pre-INSERT dedup layer, but
// that committed in its own tx BEFORE the credit grant, poisoning every Stripe
// retry once a grant failed transiently (customer paid, wallet empty). All
// dedup now runs through credit_ledger.stripe_event_id UNIQUE inside addCredits.
// Table kept (expand-only) so old rows remain queryable; drop in a later PR.
export const stripeWebhookEvents = pgTable('stripe_webhook_events', {
  eventId:     text('event_id').primaryKey(),
  type:        text('type').notNull(),
  processedAt: timestamp('processed_at', { withTimezone: true }).defaultNow().notNull(),
});

// ── Durable purchase quote ────────────────────────────────────────────────
// Written BEFORE the buyer is redirected to Stripe, and never mutated after.
// The webhook grants against THIS row, not against the live billing.credit_packs
// config and not against a charge==credit equation.
//
// Why both alternatives are wrong: the config is mutable (an admin editing a
// pack's bonus_pct between redirect and webhook would grant the NEW amount for
// the OLD charge), and a strict `credit <= amount_total` assertion breaks
// legitimate bonus packs outright — a $50 pack with a 20% bonus is SUPPOSED to
// grant $60. The immutable quote is the only thing that can validate both.
//
// pack_snapshot preserves the exact pack config that produced the quote, so a
// dispute months later can be reconstructed even after the config changed.
export const billingOrders = pgTable('billing_orders', {
  id:                 text('id').primaryKey(),
  orgId:              text('org_id').notNull().references(() => bauthOrganization.id),
  // NULL until checkout.sessions.create returns. UNIQUE so the webhook can look
  // the order up by session id, and so one session maps to exactly one order.
  stripeSessionId:    text('stripe_session_id').unique('billing_orders_session_key'),
  stripeCustomerId:   text('stripe_customer_id'),
  packId:             text('pack_id').notNull(),          // pack id, or 'custom'
  // The QUOTE. quoted_charge_cents is what Stripe is told to charge;
  // quoted_credit_micros is what the webhook is allowed to grant. Both frozen.
  quotedChargeCents:  integer('quoted_charge_cents').notNull(),
  quotedCreditMicros: bigint('quoted_credit_micros', { mode: 'number' }).notNull(),
  currency:           text('currency').notNull().default('usd'),
  packSnapshot:       jsonb('pack_snapshot').$type<Record<string, unknown>>().default({}),
  // ORDER_STATES in billingOrders.ts: 'quoted' | 'paid' | 'granted' | 'refunded' |
  // 'disputed' | 'canceled' | 'expired' | 'held' (paid at Stripe, not credited:
  // an operator must refund or grant).
  state:              text('state').notNull().default('quoted'),
  createdBy:          text('created_by'),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:          timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('billing_orders_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
  stateIdx:   index('billing_orders_state_idx').on(t.state),
  // Added NOT VALID (see its migration).
  stateCk:    check('billing_orders_state_ck',
    sql`${t.state} in ('quoted', 'paid', 'granted', 'refunded', 'disputed', 'canceled', 'expired', 'held')`),
}));

// ── Saved cards ───────────────────────────────────────────────────────────
// Populated ONLY by the explicit "add card" flow (Checkout in mode:'setup', which
// creates a SetupIntent and attaches a reusable PaymentMethod to the Customer).
// A one-off credit purchase deliberately does NOT save the card — a customer who
// never asked us to keep their card must not end up with one on file.
// Card metadata only — no PAN, no CVC, nothing PCI-relevant ever lands here.
export const billingPaymentMethods = pgTable('billing_payment_methods', {
  id:                    text('id').primaryKey(),
  orgId:                 text('org_id').notNull().references(() => bauthOrganization.id),
  stripePaymentMethodId: text('stripe_payment_method_id').notNull().unique('billing_pm_stripe_id_key'),
  stripeCustomerId:      text('stripe_customer_id').notNull(),
  brand:                 text('brand'),
  last4:                 text('last4'),
  expMonth:              integer('exp_month'),
  expYear:               integer('exp_year'),
  // Stripe's stable per-card hash (same PAN → same fingerprint within an account).
  // The pm_ id is NOT a card identity: entering the same card in two checkouts
  // mints two PaymentMethods, which is how one card became four rows in the UI.
  // This is the identity the anti-duplicate index below is built on.
  fingerprint:           text('fingerprint'),
  isDefault:             boolean('is_default').notNull().default(false),
  // Soft-detach: keep the row so a historical topup_attempt still resolves to
  // the card it used, even after the customer removes it.
  detachedAt:            timestamp('detached_at', { withTimezone: true }),
  createdAt:             timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgIdx: index('billing_pm_org_idx').on(t.orgId),
  // One ACTIVE row per (org, card). Partial so removed rows never block re-adding
  // the same card, and NULL fingerprints (rows written before Stripe's hash was
  // stored) never collide with each other — Postgres treats NULLs as distinct.
  liveCardIdx: uniqueIndex('billing_pm_org_fingerprint_live_idx')
    .on(t.orgId, t.fingerprint)
    .where(sql`detached_at IS NULL`),
}));

// ── Auto top-up attempt state machine ─────────────────────────────────────
// One row per attempt. The row is the CLAIM: the sweep inserts 'pending' under a
// partial unique index that permits at most ONE in-flight attempt per org, so a
// 60s sweep firing again before the first PaymentIntent's webhook lands cannot
// create a second charge. That guarantee lives in the DB, not in a leader lock.
//
// stripe_idempotency_key is PER ATTEMPT and derived from the attempt id: a static
// key cannot represent future top-ups (Stripe prunes idempotency keys after ~24h),
// and reusing one would either collapse two legitimate top-ups into one charge or
// silently replay a stale response.
export const topupAttempts = pgTable('topup_attempts', {
  id:                    text('id').primaryKey(),
  orgId:                 text('org_id').notNull().references(() => bauthOrganization.id),
  // 'pending' → 'processing' → 'succeeded' | 'failed' | 'requires_action' | 'canceled'
  // Terminal states are succeeded/failed/canceled. requires_action is terminal for
  // the SWEEP (only the customer can resolve SCA) but recoverable by the customer.
  // The legal moves are src/topupAttemptState.ts (ALLOWED_FROM); succeeded never
  // moves, and failed/canceled move only to succeeded when Stripe took the money.
  state:                 text('state').notNull().default('pending'),
  // Decision inputs, frozen at claim time so the audit trail explains WHY we charged.
  triggerBalanceMicros:  bigint('trigger_balance_micros', { mode: 'number' }).notNull(),
  thresholdMicros:       bigint('threshold_micros', { mode: 'number' }).notNull(),
  targetMicros:          bigint('target_micros', { mode: 'number' }).notNull(),
  // What we charge and what we grant on success. Derived from top-up-to-target.
  chargeCents:           integer('charge_cents').notNull(),
  creditMicros:          bigint('credit_micros', { mode: 'number' }).notNull(),
  stripePaymentIntentId: text('stripe_payment_intent_id').unique('topup_attempts_pi_key'),
  stripeIdempotencyKey:  text('stripe_idempotency_key').notNull().unique('topup_attempts_idem_key'),
  // HOW this attempt was charged — 'payment_intent' (a bare off-session PI) or
  // 'invoice' (invoice → finalize → pay, which yields a numbered PDF). Recorded on
  // the ROW rather than read from flags.topup_invoices at recovery time, because
  // the flag can flip while an attempt is in flight and the two routes have
  // different "did my charge happen?" answers: the PI route replays its creation
  // under stripe_idempotency_key, while the invoice route must re-read the invoice
  // (replaying a PI create for an invoice-charged attempt would mint a SECOND
  // charge Stripe has no way to collapse).
  chargeMode:            text('charge_mode').notNull().default('payment_intent'),
  // The invoice this attempt was charged through ('invoice' mode only). UNIQUE so
  // a redelivered invoice.* event resolves to exactly one attempt.
  stripeInvoiceId:       text('stripe_invoice_id').unique('topup_attempts_invoice_key'),
  paymentMethodId:       text('payment_method_id'),
  failureCode:           text('failure_code'),
  failureMessage:        text('failure_message'),
  // Set when the grant lands, so a redelivered payment_intent.succeeded is a no-op
  // even if the ledger key were somehow absent.
  grantedAt:             timestamp('granted_at', { withTimezone: true }),
  settledAt:             timestamp('settled_at', { withTimezone: true }),
  createdAt:             timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:             timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('topup_attempts_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
  stateIdx:   index('topup_attempts_state_idx').on(t.state),
  // The set AttemptState names (autoTopup.ts). Added NOT VALID (migration 0175).
  stateCk:    check('topup_attempts_state_ck',
    sql`${t.state} in ('pending', 'processing', 'succeeded', 'failed', 'requires_action', 'canceled')`),
}));

// ── Stripe invoices (the customer's paperwork) ────────────────────────────
// A local MIRROR of the Stripe Invoice objects raised for this org, written only
// by the invoice.* webhook handlers. Deliberately NOT a money record: nothing
// here grants, revokes or reconciles credit — credit_ledger remains the single
// accounting truth, and the invoice.* handlers are forbidden from touching it.
//
// WHY MIRROR AT ALL rather than proxying Stripe on every page load: the billing
// tab has to list invoices for an org, and the Stripe list API is per-CUSTOMER
// with no org concept, paginates by cursor (the UI pages by offset), and would
// put an upstream call — and an upstream outage — on a read the dashboard makes
// constantly. Every other list in the billing surface is served from Postgres for
// the same reason (see paymentsAdmin's "pure DB, no Stripe call" note).
//
// hosted_url / pdf_url are stored, not re-derived: Stripe's hosted invoice links
// are stable for the life of the invoice, so the row is self-sufficient and a
// customer can still download last quarter's PDF while Stripe is unreachable.
export const billingInvoices = pgTable('billing_invoices', {
  // Stripe's own id (in_…). The natural key: every invoice.* redelivery for the
  // same invoice upserts this row rather than appending a duplicate.
  id:                 text('id').primaryKey(),
  orgId:              text('org_id').notNull().references(() => bauthOrganization.id),
  // Stripe's human-facing document number (e.g. "B1F4A2C3-0001"). NULL on a draft
  // — Stripe assigns it at finalization.
  number:             text('number'),
  // 'draft' | 'open' | 'paid' | 'void' | 'uncollectible' — Stripe's own vocabulary,
  // stored verbatim so the UI never has to reverse a translation.
  status:             text('status').notNull(),
  amountDueCents:     integer('amount_due_cents').notNull().default(0),
  amountPaidCents:    integer('amount_paid_cents').notNull().default(0),
  currency:           text('currency').notNull().default('usd'),
  hostedUrl:          text('hosted_url'),
  pdfUrl:             text('pdf_url'),
  // What this invoice was raised FOR, so the list can label a row without a join
  // that only sometimes resolves: 'purchase' (Checkout credit purchase),
  // 'topup' (off-session auto top-up), 'other' (raised in the Stripe dashboard).
  source:             text('source').notNull().default('other'),
  // Cross-references. All nullable — an invoice raised by hand in the Stripe
  // dashboard has none of them.
  orderId:            text('order_id'),
  topupAttemptId:     text('topup_attempt_id'),
  paymentIntentId:    text('payment_intent_id'),
  stripeCustomerId:   text('stripe_customer_id'),
  // Stripe's own timestamps, NOT ours: the document is dated by the issuer, and a
  // row written by a webhook that arrived late must still say when the invoice was
  // actually raised. created_at below is when WE first saw it.
  issuedAt:           timestamp('issued_at', { withTimezone: true }),
  dueAt:              timestamp('due_at', { withTimezone: true }),
  paidAt:             timestamp('paid_at', { withTimezone: true }),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:          timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // The list query: one org, newest first.
  orgTimeIdx: index('billing_invoices_org_time_idx').on(t.orgId, t.issuedAt.desc().nullsFirst()),
  orderIdx:   index('billing_invoices_order_idx').on(t.orderId),
  attemptIdx: index('billing_invoices_attempt_idx').on(t.topupAttemptId),
  // The set InvoiceStatus names (billingInvoices.ts). Added NOT VALID (migration 0175).
  statusCk:   check('billing_invoices_status_ck',
    sql`${t.status} in ('draft', 'open', 'paid', 'void', 'uncollectible')`),
}));

// ── Operator-issued refunds ───────────────────────────────────────────────
// One row per refund an admin issues from the panel. The row is the CLAIM: it is
// inserted BEFORE the Stripe call, under a UNIQUE on the namespaced idempotency
// key, so two operators (or one double-click, or a proxy replaying the POST)
// cannot put two refunds on the same charge.
//
// WHY THIS TABLE AND NOT JUST STRIPE'S IDEMPOTENCY KEY. Both are needed and they
// stop different failures. Stripe's key collapses a RETRY after a lost response —
// but only for ~24h, and only once the request has reached Stripe. This row
// collapses a CONCURRENT double-submit at our own DB, before any network call,
// and it survives forever as the record of who asked for what and why. Neither
// alone is sufficient: without the Stripe key a retry after a timeout issues a
// second real refund; without this row two parallel requests both pass their
// pre-checks and race into Stripe with different keys.
//
// It is deliberately NOT the money record — credit_ledger is, written by the
// shared refund handler off the `refund:<id>` key. This table records the
// INTENT and its outcome, which is what an operator triaging "did my refund go
// through?" actually needs to see.
export const billingRefundRequests = pgTable('billing_refund_requests', {
  id:              text('id').primaryKey(),
  orgId:           text('org_id').notNull().references(() => bauthOrganization.id),
  // The charge being reversed, by both of its names (see refunds.ts: a purchase
  // is a Checkout Session wrapped around a PaymentIntent, and a refund only ever
  // names the PI).
  paymentIntentId: text('payment_intent_id').notNull(),
  checkoutSessionId: text('checkout_session_id'),
  orderId:         text('order_id'),
  // What was asked for, in Stripe's unit. NULL amount == "refund whatever is
  // still refundable", resolved to a number before the call and stored here.
  amountCents:     integer('amount_cents').notNull(),
  currency:        text('currency').notNull().default('usd'),
  // 'pending' → 'succeeded' | 'failed'. 'pending' also covers the window where
  // Stripe accepted the refund but has not settled it (ACH-style rails), and the
  // crash window between the claim and the API call — an operator seeing a stuck
  // 'pending' row knows to check Stripe before re-issuing.
  state:           text('state').notNull().default('pending'),
  stripeRefundId:  text('stripe_refund_id').unique('billing_refund_requests_refund_key'),
  stripeReason:    text('stripe_reason'),           // duplicate|fraudulent|requested_by_customer
  // WHY, in the operator's words. Required by the API, mirrored into the audit
  // row and the customer-visible ledger line.
  reason:          text('reason').notNull(),
  failureCode:     text('failure_code'),
  failureMessage:  text('failure_message'),
  // The namespaced business key. UNIQUE is the whole point of this row.
  idempotencyKey:  text('idempotency_key').notNull().unique('billing_refund_requests_idem_key'),
  actorId:         text('actor_id'),
  actorType:       text('actor_type').notNull().default('admin'),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:       timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('billing_refund_requests_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
  piIdx:      index('billing_refund_requests_pi_idx').on(t.paymentIntentId),
  // The states payments.ts and markRefundRequestState write. Added NOT VALID (migration 0175).
  stateCk:    check('billing_refund_requests_state_ck', sql`${t.state} in ('pending', 'succeeded', 'failed')`),
}));

// ── Fenced per-sandbox metering watermark ─────────────────────────────────
// THE anchor for "what has already been billed", replacing MAX(billing_events.ts).
//
// Why the old anchor was unsafe: reading MAX(ts) and then inserting is
// read-then-write with no atomicity, so two concurrent samplers (leader failover,
// a control-pool blip that leaves the old leader believing it still holds the
// lease, blue-green drain) both read the same anchor and both bill the same
// seconds. A UNIQUE on (sandbox_id, ts, size_class) does NOT fix that: each
// sampler stamps its own now(), so both rows are distinct and both insert cleanly.
//
// The fix is a compare-and-swap. A biller reads billed_through, computes the
// interval, then in ONE transaction inserts the billing_events rows AND does
//   UPDATE ... SET billed_through = $new WHERE sandbox_id = $id AND billed_through = $observed
// If that UPDATE reports 0 rows another biller already claimed the interval, the
// transaction rolls back and no rows are written. This is what makes the sampler,
// the stop-flush and the delete-flush mutually exclusive without any lock.
export const sandboxBillingWatermark = pgTable('sandbox_billing_watermark', {
  sandboxId:     text('sandbox_id').primaryKey(),
  // Everything strictly before this instant has been billed for compute.
  billedThrough: timestamp('billed_through', { withTimezone: true }).notNull(),
  // Storage advances independently: a stopped rootfs still occupies NVMe, so
  // storage keeps accruing across a gap that compute must not be billed for.
  storageBilledThrough: timestamp('storage_billed_through', { withTimezone: true }),
  // Set by the terminal flush (delete/reap). Once stamped, no further interval is
  // ever billed for this sandbox, so a racing sampler cycle cannot re-bill a
  // deleted box.
  finalizedAt:   timestamp('finalized_at', { withTimezone: true }),
  // A starting browser's sandbox (billingHold.ts): the sampler skips it until the browser is
  // handed out, when the hold is lifted and billed_through moves to that instant; a create that
  // never hands it out moves billed_through to its deletion. Null for every other sandbox.
  held:          boolean('held'),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),

  // ── Accumulators ────────────────────────────────────────────────────────
  // Everything below is maintained by the SAME compare-and-swap described
  // above. The increments are extra SET clauses on the existing UPDATE, not a
  // second statement: a settlement that loses the CAS contributes nothing at
  // all, so `+=` is exactly-once under a fence that already exists rather than
  // under a new one that would have to be argued about.
  //
  // Why they exist: billing_events answers "what did this sandbox use" only by
  // re-aggregating one immutable row per resource per minute. That makes row
  // count a function of TIME (sandboxes x 2 x 1440 per day) and every read a
  // scan. These columns answer the same question in a primary-key lookup, and
  // they are what lets the per-minute rows eventually stop being written.

  // Self-describing identity, so usage can be attributed without joining
  // `sandboxes` — the reconciler hard-deletes those rows 30 days after a soft
  // delete, and a usage record that evaporates with its sandbox is not a record.
  orgId:   text('org_id'),
  userId:  text('user_id'),
  openedAt: timestamp('opened_at', { withTimezone: true }),

  // Lifetime totals. Monotone, never reset. QUANTITIES ONLY, deliberately:
  // prices change, and a single lifetime money total would silently re-price
  // history every time one did.
  lifeCpuSecs:        bigint('life_cpu_secs',         { mode: 'number' }).notNull().default(0),
  lifeRamGibSecs:     bigint('life_ram_gib_secs',     { mode: 'number' }).notNull().default(0),
  lifeStorageGibSecs: bigint('life_storage_gib_secs', { mode: 'number' }).notNull().default(0),
  lifeSampleCount:    bigint('life_sample_count',     { mode: 'number' }).notNull().default(0),

  // DEAD — an abandoned second design, kept only because dropping a column is
  // not expand-only.
  //
  // These staged an hour of evidence to be flushed on the hour roll. That is
  // the hourly-bucket shape billing_usage_segments explicitly rejects: bucketing
  // on the hour leaves row count a function of TIME, which is the defect being
  // removed. Nothing has ever written any of them (grep: only `open_ver` below
  // is written, and only as a fence), and nothing reads them.
  //
  // NOT DROPPED IN THIS CHANGE, deliberately. A rolling deploy runs old CP
  // processes whose sampler still SELECTs open_bucket_key; dropping the column
  // under them breaks the whole fleet's metering, not just the new path. The
  // DROP is a contract-phase migration for a later release, once no running
  // process references them.
  openBucketStart:       timestamp('open_bucket_start', { withTimezone: true }),
  openBucketKey:         text('open_bucket_key'),
  openCpu:               integer('open_cpu'),
  openRamMb:             integer('open_ram_mb'),
  openDiskGb:            integer('open_disk_gb'),
  openCpuPriceMicros:    bigint('open_cpu_price_micros',     { mode: 'number' }),
  openRamPriceMicros:    bigint('open_ram_price_micros',     { mode: 'number' }),
  openStoragePriceMicros: bigint('open_storage_price_micros', { mode: 'number' }),
  openCpuSecs:        bigint('open_cpu_secs',         { mode: 'number' }).notNull().default(0),
  openRamGibSecs:     bigint('open_ram_gib_secs',     { mode: 'number' }).notNull().default(0),
  openStorageGibSecs: bigint('open_storage_gib_secs', { mode: 'number' }).notNull().default(0),
  openSampleCount:    integer('open_sample_count').notNull().default(0),

  // Monotone counter, bumped by every writer that touches an open_* column.
  //
  // IT IS NOW A FENCE. The sampler reads it with the anchors, carries it on the
  // claim, and the compare-and-swap requires `open_ver = <observed>` alongside
  // billed_through (billing.ts, gated on the accumulator flag).
  //
  // Why it had to become one: billed_through is a sufficient fence only while
  // every writer that touches open_* also advances it. Closing a staged bucket
  // into an immutable segment is the first writer that does not — it rewrites
  // the staged columns and leaves billed_through alone. Without open_ver in the
  // predicate a settlement holding the pre-close bucket still wins its claim and
  // flushes stale staged seconds into a second segment, counting them twice.
  openVer: bigint('open_ver', { mode: 'number' }).notNull().default(0),

  // THE FLEET-READINESS SIGNAL, and the only one available without a process
  // registry.
  //
  // Stamped with now() by every settlement that writes segments, on the SAME
  // compare-and-swap that advances the watermark. A control-plane build that
  // predates segments advances `updated_at` and leaves this alone, so
  //
  //     updated_at > seg_writer_at
  //
  // means THIS row's last settlement came from a process that does not write
  // segments -- which is exactly the question the cutover has to answer and
  // could not.
  //
  // Why it matters at the cutover and not only at 'accumulators': once the
  // coverage boundary is set, readers ignore raw uptime rows above it. An older
  // process still settling in 'dual' writes those rows and no segment, so its
  // usage is counted by NEITHER side while its wallet is still debited. The
  // sampler runs under a single leader lease, but the stop and delete flushes
  // run on whichever process served the request, so "a writer is working" was
  // never evidence that every writer is.
  //
  // Not indexed, and must never be: it is rewritten by every settlement, and an
  // index on it would make all of them non-HOT.
  segWriterAt: timestamp('seg_writer_at', { withTimezone: true }),
}, (t) => ({
  // CHECK cannot express monotonicity (no OLD/NEW), but it makes a sign error
  // impossible — and a negative accumulator is the one corruption that would
  // quietly under-bill forever.
  nonNeg: check('sbx_bill_wm_nonneg_chk', sql`
    ${t.lifeCpuSecs} >= 0 AND ${t.lifeRamGibSecs} >= 0 AND ${t.lifeStorageGibSecs} >= 0
    AND ${t.openCpuSecs} >= 0 AND ${t.openRamGibSecs} >= 0 AND ${t.openStorageGibSecs} >= 0
    AND ${t.openSampleCount} >= 0 AND ${t.openVer} >= 0`),
  // NOTE: no index may be added on any open_* or life_* column. They are
  // rewritten every settlement, and an indexed (or partial-index-predicate)
  // column blocks HOT updates on the hottest row in the system.
}));

// Every settlement the database REFUSED, and who tried to make it.
//
// THE HOLE. A control plane built between 2026-08-11 and 2026-09-08 understands
// `billing.write_mode='accumulators'` and has no segment writer, so it does not
// stamp seg_writer_at. In that mode it advances billed_through and DEBITS THE
// WALLET while recording the interval nowhere any reader can see: it writes no
// raw row (the mode says not to) and no segment (it cannot). Every existing
// detector is blind to it by construction — uncoveredMeteredRows looks for raw
// rows with no covering segment, and in this mode there are no rows.
//
// It is not bounded by one flush either. leader.ts's lease claim carries no
// version predicate, so such a build can win the sampler lease after the current
// leader dies and become the writer for the WHOLE FLEET, with 100% of usage
// unrecorded and undetected for as long as that process lives.
//
// NOTHING IN THE APPLICATION CAN FENCE THIS, and that is why the fence is a
// trigger. A heartbeat registry cannot: an old build never registers, and the
// absence of a heartbeat is not evidence of absence. The advisory generation
// lock cannot: an old build never takes it. Only the database binds code that
// does not cooperate, because only the database is on the other side of the
// connection from every writer there will ever be.
//
// Written ONLY by trg_billing_refuse_unstamped_settlement (migration 0082), and
// only on a refusal, so on a healthy fleet this table stays empty forever and
// costs one WHEN-clause evaluation per settlement. A row here is read by
// cutoverBlockers (it refuses the accumulators transition), by the boundary
// sentinel (it publishes the gauge and fires the alert) and by a human, who
// needs `application`/`client_addr`/`backend_pid` to name the box to drain.
export const billingWriterFenceHits = pgTable('billing_writer_fence_hits', {
  // bigserial for the same reason sandbox_deletions uses it: the row is
  // INSERTed by a trigger that supplies no id.
  id:               bigserial('id', { mode: 'number' }).primaryKey(),
  sandboxId:        text('sandbox_id').notNull(),
  // The claim that was refused, both ends. new > old is half the trigger
  // condition, and the difference is the interval the offender would have
  // charged for and recorded nowhere.
  oldBilledThrough: timestamp('old_billed_through', { withTimezone: true }).notNull(),
  newBilledThrough: timestamp('new_billed_through', { withTimezone: true }).notNull(),
  // The storage arm advances independently of the compute one, so a storage-only
  // refusal logged nothing but two EQUAL compute watermarks and read as a no-op.
  // Nullable because the arm itself is (migration 0085).
  oldStorageBilledThrough: timestamp('old_storage_billed_through', { withTimezone: true }),
  newStorageBilledThrough: timestamp('new_storage_billed_through', { withTimezone: true }),
  // The stamp that did NOT move, which is the whole tell. NULL means the row has
  // never been settled by a build with the segment writer at all.
  segWriterAt:      timestamp('seg_writer_at', { withTimezone: true }),
  // True when the refused UPDATE was also stamping finalized_at, i.e. a terminal
  // (delete/reap) flush rather than a sampler or stop flush. Worth separating:
  // the delete path is the one most likely to run somewhere other than the
  // sampler leader, and a fenced delete will be retried by the reconciler's
  // close-out sweep rather than lost.
  terminal:         boolean('terminal').notNull().default(false),
  // The state the fence was armed by, captured at refusal time because both are
  // mutable and an operator reading this row a day later cannot recover either.
  // A NULL write_mode means there was no override row at all, i.e. the shipped
  // default — which is itself worth knowing, because with a boundary set that
  // combination is the OTHER unreadable one.
  boundary:         text('boundary'),
  writeMode:        text('write_mode'),
  // WHO. Same set and the same reasoning as sandbox_deletions: the app pool sets
  // application_name and psql does not, which is itself the tell; inet_client_addr
  // is NULL over a unix socket, which says the offender is on the database host.
  dbUser:           text('db_user').notNull(),
  application:      text('application'),
  clientAddr:       text('client_addr'),
  clientPort:       integer('client_port'),
  backendPid:       integer('backend_pid').notNull(),
  txid:             bigint('txid', { mode: 'number' }).notNull(),
  statementStart:   timestamp('statement_start', { withTimezone: true }).notNull(),
  query:            text('query'),
  refusedAt:        timestamp('refused_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // The readiness window is a time range over the whole table — that is the only
  // question the gate and the sentinel ask — so the time index is the one that
  // matters. Born with the table, so the hot-table index lint does not apply and
  // never will: nothing writes here on a healthy fleet.
  refusedIdx: index('bill_wfence_refused_idx').on(t.refusedAt),
  // "Which sandbox is this process settling" — the second question, asked once a
  // hit exists.
  sandboxIdx: index('bill_wfence_sandbox_idx').on(t.sandboxId, t.refusedAt),
}));

// ── Period accumulators — the enforcement read path ────────────────────────
// What turns a spend-limit decision from a month-long GROUP BY over a
// multi-hundred-megabyte table, run per limited org per cycle on every CP
// process, into one primary-key lookup.
//
// TWO money columns on purpose, and they are ALLOWED to differ:
//   accrued_micros — the metering truth. numeric(38,6) so it keeps exact parity
//                    with the un-rounded SUM every reader computes today
//                    (storage divides by 3600.0 before summing).
//   debited_micros — the cash truth. bigint, accumulating the SAME integers
//                    handed to useCredits, which is what makes reconciliation
//                    against credit_ledger an exact equality instead of a
//                    tolerance.
// Their difference is sub-microdollar rounding, and watching it is a live
// invariant rather than a hope.
export const billingUsagePeriodOrg = pgTable('billing_usage_period_org', {
  orgId:         text('org_id').notNull().references(() => bauthOrganization.id),
  // Matches the month start the spend-limit readers already compute (1st, UTC).
  periodStart:   timestamp('period_start', { withTimezone: true }).notNull(),
  accruedMicros: numeric('accrued_micros', { precision: 38, scale: 6 }).notNull().default('0'),
  debitedMicros: bigint('debited_micros', { mode: 'number' }).notNull().default(0),
  settleCount:   bigint('settle_count',   { mode: 'number' }).notNull().default(0),
  // Volume storage metered in ANY region (volumeMetering.ts), shipped here by
  // the settlement outbox. Its own column so accrued/debited/settle_count stay
  // the sandbox meters' counters the reconciler checks against the ledger.
  volumeAccruedMicros: bigint('volume_accrued_micros', { mode: 'number' }).notNull().default(0),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.periodStart] }),
}));

export const billingUsagePeriodUser = pgTable('billing_usage_period_user', {
  orgId:         text('org_id').notNull().references(() => bauthOrganization.id),
  userId:        text('user_id').notNull(),
  periodStart:   timestamp('period_start', { withTimezone: true }).notNull(),
  accruedMicros: numeric('accrued_micros', { precision: 38, scale: 6 }).notNull().default('0'),
  settleCount:   bigint('settle_count', { mode: 'number' }).notNull().default(0),
  // Storage of the volumes this member created (volumes.created_by), metered
  // in ANY region and shipped by the settlement outbox. Its own column, as on
  // billing_usage_period_org, so accrued_micros stays the sandbox meters'.
  volumeAccruedMicros: bigint('volume_accrued_micros', { mode: 'number' }).notNull().default(0),
  updatedAt:     timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.userId, t.periodStart] }),
  // The per-user cap sweep reads every capped user in an org for one period.
  orgPeriodIdx: index('billing_usage_period_user_org_period_idx').on(t.orgId, t.periodStart),
}));

// ── Usage segments — the immutable evidence, at lifecycle grain ────────────
//
// This is what replaces two immutable rows per sandbox per minute.
//
// A segment covers one continuous span, FOR ONE RESOURCE, during which nothing
// that affects price changed: same shape, same price, same billable state. It
// is opened by the first settlement that bills that resource and closed the
// moment any of those change — a resize, a price change, a stop, a delete, a
// month rollover. A sandbox that runs unchanged for three months is therefore
// two rows (one compute, one storage), not ~259,000.
//
// Why this shape rather than an hourly bucket: the boundary is the thing that
// actually matters. Splitting on the hour would still be a row count driven by
// TIME, which is the defect being removed; splitting on CHANGE means the table
// grows with what customers do, not with how long they wait.
//
// ── WHY ONE RESOURCE PER ROW, and not cpu+ram+storage together ─────────────
//
// Because compute and storage are billed against TWO INDEPENDENT WATERMARKS
// (billed_through and storage_billed_through) that legitimately diverge. A
// stopped sandbox bills storage and no compute; on resume, compute restarts
// from max(anchor, started_at) while storage restarts from its own anchor, and
// the two differ by up to a cycle. A single row covering both cannot be
// uniform for both at once, so apportioning it would be arithmetic over a
// span that was never true of either resource. `bill_state` therefore names
// the resource the row tracks — 'compute' (cpu+ram, one watermark) or
// 'storage' (one watermark) — and a running sandbox has exactly two open rows.
//
// A stopped-and-restarted disk keeps ONE storage row across all of it, which is
// the dominant population in a real fleet.
//
// ── THE WINDOWED-REPORTING CONTRACT, stated precisely ─────────────────────
//
// The quantities are ACCUMULATED by the settlements that moved the watermark.
// They are the authoritative record of what was billed. The span
// (started_at, effective_end) is metadata, and apportioning by it is exact ONLY
// if accrual was uniform across the span. So the writer MUST close a segment at
// EVERY billing discontinuity, not merely at every change of shape or price:
//
//   * a stop (compute stops accruing while storage continues)
//   * a resume whose compute base moved past settled_through
//   * a resize or a price change
//   * a month rollover (so `period_start` stays exact — see below)
//   * A TRUNCATED SETTLEMENT — one the cap clipped, or whose base the arrears
//     write-off moved, bills less wall-clock than it spans, and no state
//     change marks it. This is the discontinuity that has no other signal, so
//     the writer isolates such a settlement into its OWN segment, opened and
//     closed by that one settlement. A long settlement that billed its whole
//     span is not one of these, and extends its segment like any other.
//
// APPORTIONMENT IS BY SPAN, NOT BY billed_secs:
//
//   effective_end = COALESCE(ended_at, settled_through)
//   span_secs     = EXTRACT(EPOCH FROM effective_end - started_at)
//   share         = overlap_secs / span_secs
//
// and `billed_secs` is the CHECKABLE UNIFORMITY BOUND rather than an equality:
//
//   uniform  iff  span_secs - billed_secs <= settle_count
//
// The bound, not `billed_secs == span`, is what is actually true of this
// system. `boundedSecs` FLOORS each interval to whole seconds while the
// watermark advances to the full sample instant, so every settlement discards a
// sub-second remainder — under one second each, hence `<= settle_count`. A
// segment that fails the bound lost real wall-clock (a cap, a gap) and is NOT
// apportioned: it is attributed wholesale at effective_end, exactly the way a
// raw billing_events row is attributed wholesale at its `ts` today.
//
// (The sub-second discard is a real, pre-existing under-bill of ~0.8% at a 60s
// cadence and makes charges mildly cadence-dependent. Fixing it would RAISE
// every customer's bill, so it is a pricing decision and deliberately NOT made
// here. Apportioning by span rather than by billed_secs means this
// representation neither depends on that bug nor entrenches it: change the
// watermark advance later and the bound simply tightens to zero.)
export const billingUsageSegments = pgTable('billing_usage_segments', {
  id:        text('id').primaryKey(),
  sandboxId: text('sandbox_id').notNull(),
  orgId:     text('org_id').notNull().references(() => bauthOrganization.id),
  userId:    text('user_id'),

  // The span this segment covers. `endedAt` is null while it is still open; a
  // reader must use COALESCE(ended_at, settled_through) as the effective end and
  // NEVER now(), or a frozen segment (metering disabled, a stopped box under a
  // flag flip) reads as though it were still accruing.
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  endedAt:   timestamp('ended_at', { withTimezone: true }),

  // THE EXACT ENFORCEMENT KEY. The UTC month the settlements folded into this
  // segment landed in — the same period the spend-limit readers compute and the
  // same one billing_usage_period_org is keyed by. The writer closes a segment
  // when the period changes, so a segment belongs to exactly one period and a
  // month-to-date read is a SUM over an equality predicate rather than
  // apportionment across a boundary. Enforcement must never apportion: a spend
  // limit that fires on an estimate is a limit that fires on the wrong number.
  // Never rewritten after insert, so it is safe to index.
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),

  // What was true for the whole span. A change in ANY of these closes it, which
  // is what makes the segment safe to price with a single multiplication and
  // guarantees nothing is ever re-priced retroactively.
  billState: text('bill_state').notNull(),          // 'compute' | 'storage'
  cpu:       integer('cpu'),
  ramMb:     integer('ram_mb'),
  diskGb:    integer('disk_gb'),
  cpuPriceMicros:     bigint('cpu_price_micros',     { mode: 'number' }),
  ramPriceMicros:     bigint('ram_price_micros',     { mode: 'number' }),
  storagePriceMicros: bigint('storage_price_micros', { mode: 'number' }),

  // Accumulated over the span, by the same settlements that move the watermark.
  cpuSecs:        bigint('cpu_secs',         { mode: 'number' }).notNull().default(0),
  ramGibSecs:     bigint('ram_gib_secs',     { mode: 'number' }).notNull().default(0),
  storageGibSecs: bigint('storage_gib_secs', { mode: 'number' }).notNull().default(0),
  accruedMicros:  numeric('accrued_micros', { precision: 38, scale: 6 }).notNull().default('0'),
  // Wall-clock seconds this segment actually billed. See the uniformity bound
  // above: this is what makes the apportionment contract checkable at read time
  // instead of assumed.
  billedSecs:     bigint('billed_secs', { mode: 'number' }).notNull().default(0),

  // The watermark value after the last settlement folded into this row, and how
  // many settlements that was.
  //
  // `settledThrough` is three things at once: the effective end of an open
  // segment, the CONTINUITY CHECK for the next settlement (its base must equal
  // this, or something happened in between and the segment must be closed), and
  // the read-side cutover discriminator (see billing.compact_read_from).
  // `settleCount` is the slack term in the uniformity bound.
  settledThrough: timestamp('settled_through', { withTimezone: true }).notNull(),
  settleCount:    bigint('settle_count', { mode: 'number' }).notNull().default(0),

  // 'resize' | 'price' | 'stop' | 'gap' | 'delete' | 'period' | 'cap' |
  // 'cap_next' | 'flag' | 'reanchor' | 'cutover' — why it closed.
  //
  // 'cap' and 'gap' are the two that mark a NON-UNIFORM span, and a reader must
  // refuse to apportion those. 'cap_next' exists to keep that set honest: it
  // means "this span is uniform, but the settlement AFTER it was capped and had
  // to be isolated". Stamping such a segment 'cap' made the reader attribute a
  // whole healthy span wholesale to one bucket. Kept because "the shape
  // changed" and "the customer stopped" produce identical numbers and
  // completely different questions.
  closeReason: text('close_reason'),

  // Monotone per sandbox, DERIVED FROM THE WATERMARK FENCE rather than from a
  // MAX()+1 subquery: a settlement bumps open_ver exactly once under the
  // compare-and-swap, and opens at most one segment per resource, so
  // (open_ver, resource) is unique per sandbox by construction and needs no
  // second race to be won.
  segmentVersion: integer('segment_version').notNull(),

  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // A COLLISION HERE IS AN INVARIANT VIOLATION, NOT A RETRY.
  //
  // A segment is only ever written by the transaction that WON the watermark
  // compare-and-swap, so exactly-once is already inherited from a fence that
  // exists. That is why the insert must NOT carry ON CONFLICT DO NOTHING: under
  // that fence a duplicate cannot happen, and if it does, DO NOTHING would
  // keep the watermark advance while dropping the evidence — the watermark
  // would move past seconds recorded in no segment, silently and permanently.
  // Letting it raise rolls the whole batch back, which the sampler already
  // treats as "deferred, retried next cycle". These two unique indexes exist to
  // convert a fence BUG into a rollback instead of a corruption.
  sbxVersionUniq: uniqueIndex('billing_usage_segments_sbx_version_uniq').on(t.sandboxId, t.segmentVersion),
  // Customer usage for one sandbox, newest first.
  sbxTimeIdx: index('billing_usage_segments_sbx_time_idx').on(t.sandboxId, t.startedAt.desc().nullsFirst()),
  // Windowed reporting: every segment overlapping [from, to) for an org. The
  // window predicate leads on the END of the segment (a segment overlaps
  // [from, to) iff effective_end >= from AND started_at < to), and open rows are
  // bounded by 2x live sandboxes, so ended_at IS NULL is a cheap second arm.
  orgEndIdx: index('billing_usage_segments_org_end_idx').on(t.orgId, t.endedAt),
  sbxEndIdx: index('billing_usage_segments_sbx_end_idx').on(t.sandboxId, t.endedAt),
  // Cluster-wide admin and /metrics reads, which have no org predicate.
  endIdx:    index('billing_usage_segments_end_idx').on(t.endedAt),
  // THE EXACT ENFORCEMENT READ: month-to-date for one org, and the per-member
  // sweep that groups it by user.
  orgPeriodIdx:  index('billing_usage_segments_org_period_idx').on(t.orgId, t.periodStart),
  userPeriodIdx: index('billing_usage_segments_user_period_idx').on(t.orgId, t.userId, t.periodStart),
  // AT MOST ONE OPEN SEGMENT PER SANDBOX PER RESOURCE, enforced rather than
  // documented.
  //
  // A plain partial index would have left the invariant aspirational: the
  // (sandbox_id, segment_version) key permits two OPEN rows as long as their
  // versions differ, so a concurrent-open bug would create two live segments and
  // every later reader would count both. This replaces the original
  // billing_usage_segments_open_uniq, which was keyed on sandbox_id alone and
  // is incompatible with the two-open-rows-per-running-sandbox shape above.
  openUniq: uniqueIndex('billing_usage_segments_open_res_uniq').on(t.sandboxId, t.billState).where(sql`${t.endedAt} is null`),
  // Sign errors only. A negative accumulator is the one corruption that would
  // quietly under-bill forever, and bill_state is a two-value domain that the
  // reader dispatches on.
  sane: check('billing_usage_segments_sane_chk', sql`
    ${t.cpuSecs} >= 0 AND ${t.ramGibSecs} >= 0 AND ${t.storageGibSecs} >= 0
    AND ${t.billedSecs} >= 0 AND ${t.settleCount} >= 0
    AND ${t.billState} IN ('compute', 'storage')
    AND ${t.settledThrough} >= ${t.startedAt}`),
  // THE TWO WRITER INVARIANTS THE UNIFORMITY BOUND RESTS ON, as constraints
  // rather than as prose. The bound (span - billed_secs <= settle_count) is only
  // sound because of them, and both are cheap to state and impossible to check
  // by reading the writer later.
  //
  // A segment must end where it last BILLED, never at the instant something was
  // noticed. Closing at the event instant -- a resize at 12:01:45 on a segment
  // last settled at 12:01:00 -- stretches the span over 45 unbilled seconds AND
  // leaves the next segment starting after its own first settlement's base, so
  // span < billed_secs and the one-sided bound silently passes while
  // apportioning at several times the true rate.
  closeAligned: check('billing_usage_segments_close_aligned_chk',
    sql`${t.endedAt} IS NULL OR ${t.endedAt} = ${t.settledThrough}`),
  // billed_secs can never exceed the span. Under continuity this is a theorem
  // (each fold adds floor(dt) seconds to a span that grew by dt), so a violation
  // is proof the continuity rule was broken somewhere.
  billedWithinSpan: check('billing_usage_segments_billed_span_chk',
    sql`${t.billedSecs} <= EXTRACT(EPOCH FROM (${t.settledThrough} - ${t.startedAt}))`),
  // NOTE: NO INDEX MAY EVER INCLUDE settled_through, settle_count, billed_secs,
  // cpu_secs, ram_gib_secs, storage_gib_secs OR accrued_micros — not as a key,
  // not as an INCLUDE, not as a partial-index predicate.
  //
  // Every settlement UPDATEs exactly those columns, ~1 per open row per cycle.
  // While none of them is indexed the update is HOT: the new tuple version goes
  // on the same page, no index entry is written, and single-page pruning
  // reclaims the old version in place, so the heap stays the size of the live
  // set instead of growing by a tuple per cycle. Index ONE of them and every
  // one of those updates becomes non-HOT, which reinstates exactly the
  // time-driven growth this table exists to remove. The table is created with
  // fillfactor 50 so the free space HOT needs is there from the first page.
  // Enforced by a test (billingSegmentSchema.test.ts), not by this comment.
}));

// ── Balance notification dedup ────────────────────────────────────────────
// Deliberately NOT credit_accounts.alerted_mask: that mask is per calendar MONTH
// and is only advanced by a sweep that skips accounts with no usage_limit set, so
// reusing it would (a) never fire for the orgs that need it most and (b) reset
// mid-crisis on the 1st. Balance state is not periodic — it is edge-triggered on
// crossing down, and must re-arm only after the balance recovers.
export const billingNotifications = pgTable('billing_notifications', {
  orgId:            text('org_id').notNull().references(() => bauthOrganization.id),
  // 'balance_low' | 'credits_exhausted' | 'topup_failed' | 'topup_requires_action' | 'topup_cap_reached'
  kind:             text('kind').notNull(),
  notifiedAt:       timestamp('notified_at', { withTimezone: true }).defaultNow().notNull(),
  balanceAtNotify:  bigint('balance_at_notify', { mode: 'number' }),
  // Set when the condition clears, which re-arms the notification.
  clearedAt:        timestamp('cleared_at', { withTimezone: true }),
  // Auto top-up pause notices only: when the email went out, and when it was last
  // tried. A claimed notice with no deliveredAt is retried by the sweep, so a mail
  // outage delays the notice instead of losing it. NULL on every other kind.
  deliveredAt:          timestamp('delivered_at', { withTimezone: true }),
  deliveryAttemptedAt:  timestamp('delivery_attempted_at', { withTimezone: true }),
}, (t) => ({
  pk: primaryKey({ columns: [t.orgId, t.kind] }),
}));

// ── Org tombstones ────────────────────────────────────────────────────────
// The replacement identity for a deleted org. Because every financial table is
// NO ACTION on org_id, a hard DELETE of an org with billing history now fails;
// the delete path soft-deletes and records here instead. Keeps the ledger's
// org_id a valid FK forever while still recording that the tenant is gone.
export const orgTombstones = pgTable('org_tombstones', {
  orgId:      text('org_id').primaryKey().references(() => bauthOrganization.id),
  name:       text('name'),
  email:      text('email'),
  deletedAt:  timestamp('deleted_at', { withTimezone: true }).defaultNow().notNull(),
  deletedBy:  text('deleted_by'),
  reason:     text('reason'),
});

// ── Org suspensions ───────────────────────────────────────────────────────
// A REVERSIBLE freeze, as opposed to the permanent archival above. A suspended
// org keeps its data and its running sandboxes; it just cannot start new spend
// or mutate anything until the suspension lifts. Deletion is the wrong tool for
// "stop this tenant for now" and there was previously nothing between the two.
//
// Its own table rather than a bauth_organization.metadata flag (where gpuEnabled
// and internal live) for one reason: that jsonb is writable BY THE TENANT via
// better-auth's /api/auth/organization/update, which guards only the reserved
// `system` key — an org could clear its own suspension. A row here is reachable
// solely through the admin surface.
//
// expires_at is REQUIRED and load-bearing: every read predicate carries
// `expires_at > now()`, so a suspension lifts itself with no sweep and no
// operator action. There is deliberately no "suspend forever" — that is what
// deletion is for.
export const orgSuspensions = pgTable('org_suspensions', {
  orgId:       text('org_id').primaryKey().references(() => bauthOrganization.id),
  reason:      text('reason').notNull(),
  suspendedAt: timestamp('suspended_at', { withTimezone: true }).defaultNow().notNull(),
  suspendedBy: text('suspended_by'),
  expiresAt:   timestamp('expires_at', { withTimezone: true }).notNull(),
  // NULL = never clean up (the default). When set, the reconciler stops — never
  // deletes or archives — this org's running sandboxes once the org has been
  // suspended for this many hours, so an unsuspend restores the tenant intact.
  cleanupGraceHours: integer('cleanup_grace_hours'),
});

// ── Promotions / coupons ──────────────────────────────────────────────────
// A promo code grants a FIXED amount of prepaid wallet credit, redeemed through
// the same applyCreditAdjustment primitive every other grant uses (atomic,
// idempotent). It is NOT a Stripe Checkout discount: the credit lands in the
// wallet. The campaign's start/end window controls only WHEN a code may be
// redeemed; credit_ttl_seconds, when set, makes the CREDIT itself expire that
// long after each redemption (promotionExpiry.ts takes back what is unspent).
//
// FINANCIAL-RETENTION RULE (same as the other billing tables): org_id/promotion_id
// are NO ACTION, never CASCADE, and a campaign is archived (disabled_at), never
// hard-deleted. redemptions are the money trail.
export const billingPromotions = pgTable('billing_promotions', {
  id:              text('id').primaryKey(),
  name:            text('name').notNull(),           // internal campaign name
  // Canonical form: uppercased, [A-Z0-9_-]. UNIQUE across generated AND custom
  // codes, so the two share one namespace and can never collide.
  codeNormalized:  text('code_normalized').notNull().unique('billing_promotions_code_key'),
  // FIXED credit granted per redemption. Required and finite so the campaign's
  // maximum exposure (credit x cap) is always calculable.
  creditMicros:    bigint('credit_micros', { mode: 'number' }).notNull(),
  startsAt:        timestamp('starts_at', { withTimezone: true }).notNull(),
  endsAt:          timestamp('ends_at', { withTimezone: true }).notNull(),
  // REQUIRED cap. Every promotion has a bounded financial exposure; there is no
  // unlimited campaign in v1.
  maxRedemptions:  integer('max_redemptions').notNull(),
  redemptionCount: integer('redemption_count').notNull().default(0),
  enabled:         boolean('enabled').notNull().default(true),
  notes:           text('notes'),
  createdBy:       text('created_by'),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:       timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  disabledAt:      timestamp('disabled_at', { withTimezone: true }),   // archive marker, never DELETE
  // The credit expires this long after each redemption; NULL = never (the
  // original behaviour, and what every pre-existing campaign keeps). Bounding
  // the credit's life is what bounds a campaign's real cost: a free org's pools
  // (limits.tiers.free) burn at most ~$37 of compute in 7 days, whatever the
  // face value.
  creditTtlSeconds: integer('credit_ttl_seconds'),
  // Promotions sharing a claim group are ONE offer: a person (user, org or
  // verified mailbox) redeems at most one of them. The roll-up and the flyer
  // carry different codes for the same $100.
  claimGroup:      text('claim_group'),
  // A public code is printed (a QR on a banner): the claim page may look it up
  // without signing in (GET /v1/auth/promotions/:code/preview) and its refusals
  // may say why. A private code keeps the uniform, non-enumerable error.
  isPublic:        boolean('is_public').notNull().default(false),
}, (t) => ({
  // Admin list orders by recency; the window/status is computed, not indexed.
  createdIdx: index('billing_promotions_created_idx').on(t.createdAt.desc().nullsFirst()),
}));

// One row per (promotion, org). The UNIQUE is the one-redemption-per-org gate;
// the promotion row's FOR UPDATE lock is the cap gate. Between them, two orgs
// racing for the last slot resolve to exactly one winner.
export const billingPromotionRedemptions = pgTable('billing_promotion_redemptions', {
  id:           text('id').primaryKey(),
  promotionId:  text('promotion_id').notNull().references(() => billingPromotions.id),
  orgId:        text('org_id').notNull().references(() => bauthOrganization.id),
  actorUserId:  text('actor_user_id'),
  amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
  // The credit_ledger row this redemption created, for reconciliation.
  ledgerId:     text('ledger_id'),
  redeemedAt:   timestamp('redeemed_at', { withTimezone: true }).defaultNow().notNull(),
  // The redeemer's verified mailbox, folded the way the trial folds it (no
  // +tag, no Gmail dots) and hashed: mailboxHash in credits.ts. NULL for a
  // system redemption (actor_user_id NULL).
  mailboxKey:   text('mailbox_key'),
  // Copied from the promotion at redemption, so the group uniques below can
  // bind across campaigns without a join.
  claimGroup:   text('claim_group'),
  // When the credit expires (redeemed_at + credit_ttl_seconds); NULL = never.
  expiresAt:    timestamp('expires_at', { withTimezone: true }),
  // Set once the expiry has run: when, and how much unspent credit it took back.
  expiredAt:    timestamp('expired_at', { withTimezone: true }),
  expiredMicros: bigint('expired_micros', { mode: 'number' }),
  // When the mail saying this credit is about to end went out. Set once.
  expiryWarnedAt: timestamp('expiry_warned_at', { withTimezone: true }),
}, (t) => ({
  oncePerOrg: unique('billing_promo_redemption_once').on(t.promotionId, t.orgId),
  // Once per USER as well as once per org. Orgs are free and uncapped, so
  // (promotion, org) alone priced a campaign at "credit × however many orgs one
  // person cares to create" — measured at $425 from a single $25 code before
  // this existed. Same two-key shape billing_milestone_claims already uses for
  // exactly this reason. actor_user_id is nullable and Postgres treats NULLs as
  // distinct, so this does not bind a system/ADMIN_TOKEN redemption — that
  // credential can already move credit directly, so it is not an escalation.
  oncePerUser: unique('billing_promo_redemption_user').on(t.promotionId, t.actorUserId),
  orgIdx:     index('billing_promo_redemption_org_idx').on(t.orgId),
  // NOT declared here, built CONCURRENTLY in the hand lane
  // (migrations/2026-11-05-promo-claim-indexes.sql, lint-migrations R1/R5):
  //   billing_promo_redemption_mailbox_uniq (promotion_id, mailbox_key)
  //   billing_promo_group_user_uniq         (claim_group, actor_user_id)
  //   billing_promo_group_org_uniq          (claim_group, org_id)
  //   billing_promo_group_mailbox_uniq      (claim_group, mailbox_key)
  //   billing_promo_redemption_expiry_due_idx (expires_at) WHERE unexpired
  // Postgres treats NULLs as distinct, so a NULL group or mailbox binds nothing
  // and every pre-existing campaign behaves as before. redeemPromotion refuses
  // (billing_not_ready) until the four uniques exist and are valid.
}));

// ── Card links (platinum.dev/cm/<id>) ─────────────────────────────────────
// One row per QR card an admin made: the short id printed in the QR, what the
// card's page shows (label, offer, and the drafted reply's subject and body),
// and how often a person opened it. Written only through the admin surface
// (api/cardLinksAdmin.ts) and the public scan record, both through dbGlobal.
// A card is disabled (disabled_at), never deleted: once printed, its id is
// forever. scan_window_* is the per-id-per-minute cap on scan records
// (cardLinks.ts SCANS_PER_MINUTE), kept on the row so one UPDATE both checks
// and counts under the row lock.
export const cardLinks = pgTable('card_links', {
  id:              text('id').primaryKey(),
  label:           text('label').notNull(),
  offer:           text('offer').notNull(),
  subject:         text('subject').notNull(),
  body:            text('body').notNull(),
  notes:           text('notes'),                       // admin-only, never served publicly
  enabled:         boolean('enabled').notNull().default(true),
  createdBy:       text('created_by'),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  disabledAt:      timestamp('disabled_at', { withTimezone: true }),
  scanCount:       integer('scan_count').notNull().default(0),
  lastScanAt:      timestamp('last_scan_at', { withTimezone: true }),
  scanWindowStart: timestamp('scan_window_start', { withTimezone: true }),
  scanWindowCount: integer('scan_window_count').notNull().default(0),
}, (t) => ({
  // 6 characters, a-z and 2-9 without l, o, 0, 1 (apps/web/lib/cm-links.ts CM_ID_RE).
  idCk: check('card_links_id_ck', sql`${t.id} ~ '^[a-km-np-z2-9]{6}$'`),
  createdIdx: index('card_links_created_idx').on(t.createdAt.desc()),
}));

// One row per recorded open of a card's page ('open'), or per choice a person
// clicked on it ('book' a call, 'email' us, start on their own: 'self'). Coarse
// on purpose: the device family and Vercel's city/country geo headers. No IP
// address, no User-Agent string, no cookie, no account. card_links.scan_count
// counts the opens.
export const cardLinkScans = pgTable('card_link_scans', {
  id:        text('id').primaryKey(),                    // ulid
  linkId:    text('link_id').notNull().references(() => cardLinks.id),
  scannedAt: timestamp('scanned_at', { withTimezone: true }).defaultNow().notNull(),
  action:    text('action').notNull().default('open'),
  device:    text('device').notNull(),
  city:      text('city'),
  country:   text('country'),
}, (t) => ({
  actionCk: check('card_link_scans_action_ck', sql`${t.action} in ('open', 'book', 'email', 'self')`),
  linkTimeIdx: index('card_link_scans_link_time_idx').on(t.linkId, t.scannedAt.desc()),
}));

// ── Referral program (referrals.ts, api/referrals.ts, docs/referrals.md) ────
// GLOBAL tables (db/ownership.ts), beside the money they are paid from, and
// written through dbGlobal only. User and org ids are plain text, not foreign
// keys: an earning is an accounting record and must outlive a deleted account,
// and the org teardown in tests clears these rows itself (test/factories.ts).

// One code per user, made the first time the user opens the Referrals screen.
// Stored lowercase; links match case-insensitively by lowercasing first.
export const referralCodes = pgTable('referral_codes', {
  userId:    text('user_id').primaryKey(),
  code:      text('code').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  codeKey: uniqueIndex('referral_codes_code_key').on(t.code),
  codeCk:  check('referral_codes_code_ck', sql`${t.code} ~ '^[a-z0-9]{6,16}$'`),
}));

// Who brought whom. One row per NEW user at most, written once at signup and
// never updated: attribution is immutable. The signup IP and User-Agent are
// kept only as keyed hashes, for fraud review; the raw values are not stored.
export const referrals = pgTable('referrals', {
  id:             text('id').primaryKey(),               // ref_<ulid>
  referrerUserId: text('referrer_user_id').notNull(),
  referredUserId: text('referred_user_id').notNull(),
  referredOrgId:  text('referred_org_id').notNull(),     // the new personal workspace
  code:           text('code').notNull(),
  source:         text('source').notNull(),              // cookie | body
  signupIpHash:   text('signup_ip_hash'),
  userAgentHash:  text('user_agent_hash'),
  createdAt:      timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  referredUserKey: uniqueIndex('referrals_referred_user_key').on(t.referredUserId),
  referredOrgKey:  uniqueIndex('referrals_referred_org_key').on(t.referredOrgId),
  referrerIdx:     index('referrals_referrer_created_idx').on(t.referrerUserId, t.createdAt.desc()),
  notSelfCk:       check('referrals_not_self_ck', sql`${t.referrerUserId} <> ${t.referredUserId}`),
  sourceCk:        check('referrals_source_ck', sql`${t.source} in ('cookie', 'body')`),
}));

// Landings on a referral link, counted per code per UTC day. No IP, no
// User-Agent, no cookie: the count is the whole record.
export const referralHits = pgTable('referral_hits', {
  code:  text('code').notNull(),
  day:   date('day').notNull(),
  count: integer('count').notNull().default(0),
}, (t) => ({
  pk: primaryKey({ name: 'referral_hits_pkey', columns: [t.code, t.day] }),
}));

// A payout request. PayPal and bank requests wait in 'requested' for an
// operator; a credits payout is granted at once and is born 'paid'. At most one
// request per user is open (the partial unique index), which is what stops two
// concurrent requests from spending the same balance twice.
export const referralPayouts = pgTable('referral_payouts', {
  id:             text('id').primaryKey(),               // rp_<ulid>
  userId:         text('user_id').notNull(),
  amountMicros:   bigint('amount_micros', { mode: 'number' }).notNull(),
  method:         text('method').notNull(),              // paypal | bank | credits
  payoutEmail:    text('payout_email'),                  // paypal | bank: where to reach the user
  targetOrgId:    text('target_org_id'),                 // credits: the org credited
  state:          text('state').notNull(),               // requested | paid | rejected
  clientKey:      text('client_key'),                    // the client's retry key, if it sent one
  reference:      text('reference'),                     // paid: the operator's reference note
  rejectReason:   text('reject_reason'),
  creditLedgerId: text('credit_ledger_id'),              // credits: the credit_ledger row
  decidedBy:      text('decided_by'),
  requestedAt:    timestamp('requested_at', { withTimezone: true }).defaultNow().notNull(),
  decidedAt:      timestamp('decided_at', { withTimezone: true }),
}, (t) => ({
  oneOpenIdx:   uniqueIndex('referral_payouts_one_open_idx').on(t.userId).where(sql`${t.state} = 'requested'`),
  clientKeyIdx: uniqueIndex('referral_payouts_client_key_idx').on(t.userId, t.clientKey).where(sql`${t.clientKey} IS NOT NULL`),
  userIdx:      index('referral_payouts_user_idx').on(t.userId, t.requestedAt.desc()),
  stateIdx:     index('referral_payouts_state_idx').on(t.state, t.requestedAt.desc()),
  amountCk:     check('referral_payouts_amount_ck', sql`${t.amountMicros} > 0`),
  methodCk:     check('referral_payouts_method_ck', sql`${t.method} in ('paypal', 'bank', 'credits')`),
  stateCk:      check('referral_payouts_state_ck', sql`${t.state} in ('requested', 'paid', 'rejected')`),
  targetCk:     check('referral_payouts_target_ck', sql`(${t.method} = 'credits') = (${t.targetOrgId} IS NOT NULL) AND (${t.method} = 'credits' OR ${t.payoutEmail} IS NOT NULL)`),
}));

// What a referrer earned, one row per cash row of the referred org's ledger
// (the unique source_ledger_id): a commission for a payment, a signed reversal
// for a refund or chargeback that names one, a zero 'void' row for cash that
// earned nothing (after the window, past the cap, unmatched). Integer micros.
//
//   pending -> available        after referrals.hold_days, counted from hold_from
//   available -> in_payout      a PayPal / bank request took it
//   in_payout -> paid | available   the operator paid or rejected that request
//   available -> paid           a credits payout took it
//   rejected_self               paid by the referrer's own card or customer: never counted
export const referralEarnings = pgTable('referral_earnings', {
  id:              text('id').primaryKey(),              // re_<ulid>
  referralId:      text('referral_id').notNull().references(() => referrals.id),
  referrerUserId:  text('referrer_user_id').notNull(),
  referredOrgId:   text('referred_org_id').notNull(),
  sourceLedgerId:  text('source_ledger_id').notNull(),   // the credit_ledger row this answers for
  paymentLedgerId: text('payment_ledger_id'),            // the payment a reversal reverses (self for a commission)
  kind:            text('kind').notNull(),               // commission | reversal
  cashCents:       integer('cash_cents').notNull(),      // the source row's cash_delta_cents
  rateBp:          integer('rate_bp').notNull(),         // commission rate in basis points at accrual
  amountMicros:    bigint('amount_micros', { mode: 'number' }).notNull(),
  state:           text('state').notNull(),
  note:            text('note'),
  sourceAt:        timestamp('source_at', { withTimezone: true }).notNull(),
  holdFrom:        timestamp('hold_from', { withTimezone: true }).notNull(),
  payoutId:        text('payout_id').references(() => referralPayouts.id),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  availableAt:     timestamp('available_at', { withTimezone: true }),
  paidAt:          timestamp('paid_at', { withTimezone: true }),
}, (t) => ({
  sourceKey:          uniqueIndex('referral_earnings_source_ledger_key').on(t.sourceLedgerId),
  referrerStateIdx:   index('referral_earnings_referrer_state_idx').on(t.referrerUserId, t.state),
  referralIdx:        index('referral_earnings_referral_idx').on(t.referralId),
  paymentIdx:         index('referral_earnings_payment_idx').on(t.paymentLedgerId),
  payoutIdx:          index('referral_earnings_payout_idx').on(t.payoutId).where(sql`${t.payoutId} IS NOT NULL`),
  pendingIdx:         index('referral_earnings_pending_idx').on(t.holdFrom).where(sql`${t.state} = 'pending'`),
  kindCk:             check('referral_earnings_kind_ck', sql`${t.kind} in ('commission', 'reversal')`),
  stateCk:            check('referral_earnings_state_ck', sql`${t.state} in ('pending', 'available', 'in_payout', 'paid', 'rejected_self', 'void')`),
  voidZeroCk:         check('referral_earnings_void_zero_ck', sql`${t.state} <> 'void' OR ${t.amountMicros} = 0`),
  payoutStateCk:      check('referral_earnings_payout_state_ck', sql`(${t.state} in ('in_payout', 'paid')) = (${t.payoutId} IS NOT NULL)`),
}));

// ── Automatic tier grants (tierUpgrade.ts) ────────────────────────────────
// Append-only audit of every automatic tier decision: what the engine moved an
// org from/to (or, in observe mode, WOULD have moved), the rank of the new tier,
// the mode, and a snapshot of the qualification signals at decision time. This is
// the "why did this org's limits change" trail; NO ACTION on the FK, never
// CASCADE-deleted. Milestone CREDIT grants are NOT logged here — they land in
// credit_ledger like every other grant.
export const billingTierGrants = pgTable('billing_tier_grants', {
  id:         text('id').primaryKey(),
  orgId:      text('org_id').notNull().references(() => bauthOrganization.id),
  fromTier:   text('from_tier'),                 // null = org had no explicit tier
  toTier:     text('to_tier').notNull(),
  rank:       integer('rank').notNull(),         // rank of toTier in the ladder
  mode:       text('mode').notNull(),            // 'enforce' | 'observe'
  // Signals that justified the decision: emailVerified, hasCard, cashPaidCents
  // (cumulative), rolling30dCents. For audit / dispute.
  snapshot:   jsonb('snapshot').$type<Record<string, unknown>>().default({}),
  actorType:  text('actor_type').notNull().default('system'),
  createdAt:  timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('billing_tier_grants_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
  // Observe-mode dedup: at most one "would move org → tier" row per (org, target).
  // A partial UNIQUE (not a WHERE NOT EXISTS) so concurrent observers can't both
  // insert. Enforce rows are real transitions (a reclaim cycle legitimately revisits
  // a to_tier), so they are deliberately NOT covered by this predicate.
  observeOnce: uniqueIndex('billing_tier_grants_observe_once').on(t.orgId, t.toTier).where(sql`mode = 'observe'`),
}));

// One row per milestone the engine has granted, the authoritative once-each guard.
// TWO unique constraints, both load-bearing: (milestone, org_id) stops owner
// rotation from re-claiming an org's bonus; (milestone, user_id) stops one user
// farming the bonus across many orgs. Milestones are granted only on genuine
// post-rollout events (email-verification callback, a newly saved card, a new
// verified signup) — never by scanning legacy state — so an existing org's
// long-ago-verified email or old card never retro-awards a bonus.
export const billingMilestoneClaims = pgTable('billing_milestone_claims', {
  id:          text('id').primaryKey(),
  milestone:   text('milestone').notNull(),      // 'email_verified' | 'card_linked'
  orgId:       text('org_id').notNull().references(() => bauthOrganization.id),
  userId:      text('user_id').notNull(),
  amountMicros: bigint('amount_micros', { mode: 'number' }).notNull(),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  oncePerOrg:  unique('billing_milestone_claim_org').on(t.milestone, t.orgId),
  oncePerUser: unique('billing_milestone_claim_user').on(t.milestone, t.userId),
}));

// The current auto-assigned tier for an org (tierUpgrade.ts). ONE row per
// auto-managed org — the engine's write target, deliberately SEPARATE from the
// admin-editable limits.org_overrides blob so an admin config save can never
// blind-overwrite an auto upgrade (and vice versa), and so a single upgrade is a
// one-row write, not a rewrite of the whole fleet's JSON. The resolvers merge
// this UNDER the manual override (manual always wins; config.ts resolveOrgEntry).
// rank is the ladder rank of `tier`, stored so the engine reads the current rank
// EXPLICITLY rather than re-deriving it — a mis-derivation is how you downgrade.
export const orgAutoTier = pgTable('org_auto_tier', {
  orgId:     text('org_id').primaryKey().references(() => bauthOrganization.id),
  tier:      text('tier').notNull(),
  rank:      integer('rank').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

// Public status-page samples: one row per component per 60s (status.ts). The
// (component, ts) PK doubles as the read index for the per-component uptime
// aggregate. Append-only, self-purged to 95 days.
export const statusSamples = pgTable('status_samples', {
  component: text('component').notNull(),
  status: text('status').notNull(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
}, (t) => ({
  pk: primaryKey({ name: 'status_samples_pkey', columns: [t.component, t.ts] }),
}));

// Runtime config + feature flags (see src/config.ts). One row per overridden
// key; absence = the code default. value is a typed JSON scalar (number |
// boolean | string) validated against the config registry before write. Tiny,
// append-rarely table read into an in-memory cache — never queried on the hot
// path.
//
// value is NOT drizzle's jsonb(). The postgres driver already decodes jsonb
// (its built-in parser for oid 3802), and drizzle's jsonb column then runs
// JSON.parse a second time on any string it is handed. For a string scalar
// that looks like JSON that second parse changes the type: the stored string
// "123456" came back as the number 123456, "true" as a boolean, "null" as
// null, so a string key such as runners.github_app_id was refused on every
// load and fell back to its default. This column takes the driver's decoded
// value as is; writes encode once, exactly like jsonb().
const configValue = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => 'jsonb',
  toDriver: (v) => JSON.stringify(v),
  fromDriver: (v) => v,
});
export const appConfig = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: configValue('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
  updatedBy: text('updated_by'),
});

// Singleton-worker leader election lease (replaces the session pg_advisory_lock
// so election works through a transaction pooler like PlanetScale's PSBouncer).
// One row per scope: 'global' today; 'region:<dc>' when per-region control
// planes land — each region elects its own leader from this same table. The
// leader renews expires_at on a heartbeat; a standby takes over once it lapses.
export const leaderLease = pgTable('leader_lease', {
  scope: text('scope').primaryKey(),
  holder: text('holder').notNull(),
  acquiredAt: timestamp('acquired_at', { withTimezone: true }).defaultNow().notNull(),
  renewedAt: timestamp('renewed_at', { withTimezone: true }).defaultNow().notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

// EXPERIMENTAL on-demand app deployment (flag flags.apps_enabled). Self-
// contained module — re-exported here so drizzle-kit + migrate.ts see the
// tables. Delete this line + the apps/ dir + the 00NN_apps migration to remove.
export { apps, appDeployments } from '../apps/schema';

// Org secrets (design v2). Same self-contained shape as apps/schema.ts above.
//
// THIS LINE IS LOAD-BEARING AND SILENT WHEN MISSING. drizzle.config.ts names
// exactly two schema files (./src/db/schema.ts, ./src/auth/schema.ts); a table
// defined anywhere else is invisible to `drizzle-kit generate` unless it is
// re-exported from one of them. Without this re-export drizzle-kit emits an
// EMPTY migration and reports no error at all, so the feature ships with no
// tables and the first INSERT is the thing that tells you.
export { orgSecrets, orgSecretVersions, sandboxSecretBindings } from '../orgSecrets/schema';

// Platinum Browsers (flags.browsers_enabled). Same self-contained shape; the
// re-export is what makes drizzle-kit and the migrator see the table.
export { browsers, browserProfiles, sealedProfileTombstones, browserSigningKeys, browserRecordings, browserRecordingChunks, browserExtensions, browserCredentials, browserCaptchaSolves, browserSiteRoutes } from '../browsers/schema';

// Runners (GitHub Actions jobs on sandboxes). Same self-contained shape; the
// re-export is what makes drizzle-kit and the migrator see the tables.
export {
  runnerInstallations, runnerRepos, runnerRuns, runnerJobs, runnerVms,
  runnerWebhookDeliveries, runnerSpawnFailures, runnerAbuseFlags, runnerStickyDisks, runnerStickyLeases,
  runnerMetricPoints, runnerImages, runnerImageRequests, runnerTraceSpans,
} from '../runners/schema';
export { runnerTestTokens, runnerTestUploads, runnerTestCases, runnerTestResults, runnerTestSettings } from '../runners/tests/schema';
export { runnerIncidents, runnerIncidentUpdates } from '../runners/ops/schema';
export { runnerCacheEntries, runnerCacheRepoStats, runnerCachePolicies, runnerCacheSweeps } from '../runners/sharedcache/schema';

// Browser lifecycle events (browsers/events.ts). Its own file beside browsers/schema.ts; the
// re-export is what makes drizzle-kit and the migrator see the table.
export { browserEvents } from '../browsers/eventSchema';

// Volume caches (/v1/caches). Same self-contained shape; the re-export is what
// makes drizzle-kit and the migrator see the table.
export { volumeCacheEntries } from '../volcache/schema';

// OIDC trusts (POST /v1/auth/oidc/exchange). Same self-contained shape; the
// re-export is what makes drizzle-kit and the migrator see the table.
export { oidcTrusts } from '../oidc/schema';

// Append-only record of every sandbox tombstone, written by the
// trg_record_sandbox_deletion TRIGGER (migration 0038) rather than by any code
// path here. That is the point: audit_events only ever sees deletes that went
// through a request handler, so reconciler sweeps and hand-run psql UPDATEs left
// no trace at all — two prod bulk deletes (742 rows on 2026-07-21, 5 rows on
// 2026-07-22, several of them restorable) could not be attributed to anything.
// A trigger sees every writer.
//
// Nothing INSERTs into this from the app. It is read-only here, for the admin
// surface and for incident reconstruction: group by (txid, statementStart) to
// recover one bulk statement, and hadBackup answers "was that data loss?"
// without needing the S3 object to still exist.
export const sandboxDeletions = pgTable('sandbox_deletions', {
  // bigserial, not bigint: the row is INSERTed by a trigger that supplies no
  // id, so the column must default from a sequence.
  id:             bigserial('id', { mode: 'number' }).primaryKey(),
  sandboxId:      text('sandbox_id').notNull(),
  orgId:          text('org_id'),
  deletedAt:      timestamp('deleted_at', { withTimezone: true }).notNull(),
  prevState:      text('prev_state'),
  newState:       text('new_state'),
  errorMessage:   text('error_message'),
  hadBackup:      boolean('had_backup').notNull(),
  lastBackupAt:   timestamp('last_backup_at', { withTimezone: true }),
  // TRUE = the row was DELETEd, not tombstoned (migration 0044). The distinction
  // is the whole point: a tombstone is still restorable, a hard-deleted row
  // leaves its S3 objects with nothing to restore onto. newState is NULL for
  // these — there is no next state.
  hardDeleted:    boolean('hard_deleted').notNull().default(false),
  // The S3 objects the sandbox owned AT DEATH. The failed-start purge's
  // RETURNING clause captures `id` only, which is why the 99 orphaned backup
  // objects on prod cannot be traced to an org. These columns are how an orphan
  // gets attributed after the row is gone.
  archiveS3Key:        text('archive_s3_key'),
  backupS3Key:         text('backup_s3_key'),
  snapRefsRootfsKey:   text('snap_refs_rootfs_key'),
  snapRefsMemKey:      text('snap_refs_mem_key'),
  snapRefsSidecarKey:  text('snap_refs_sidecar_key'),
  // Bucket-qualified locators survive disposal failures; older records remain
  // unknown (NULL), not attributed to whichever bucket is configured today.
  archiveS3Bucket:       text('archive_s3_bucket'),
  backupS3Bucket:        text('backup_s3_bucket'),
  snapRefsBucket:        text('snap_refs_bucket'),
  snapRefsDescriptorKey: text('snap_refs_descriptor_key'),
  dbUser:         text('db_user').notNull(),
  application:    text('application'),
  clientAddr:     text('client_addr'),
  backendPid:     integer('backend_pid').notNull(),
  txid:           bigint('txid', { mode: 'number' }).notNull(),
  statementStart: timestamp('statement_start', { withTimezone: true }).notNull(),
  query:          text('query'),
  recordedAt:     timestamp('recorded_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  sandboxIdx: index('sbx_del_sandbox_idx').on(t.sandboxId),
  txidIdx:    index('sbx_del_txid_idx').on(t.txid, t.statementStart),
}));

// Inventory of backup objects in S3 that have NO sandboxes row at all.
//
// Measured on prod 2026-08-13: 99 such objects under prod/backups/, 230.28 GiB
// (+3 under prod/archives/, 8.32 GiB). Every one was minted by the 24 h
// failed-start purge in reconciler.ts, which hard-DELETEs the row and — unlike
// the 30 d soft-delete purge two statements above it — never captures
// backup_s3_key, so reapS3Keys never learns the object exists.
//
// Why a table and not a column, a tag, or a lifecycle rule:
//   - the row is GONE, so nothing keyed on it can hold, find or reap the object;
//   - the bucket has no lifecycle configuration, no versioning and no object
//     lock (all three queried on platinum-production, 2026-08-13), so S3 will
//     neither expire the object nor let us undo a delete;
//   - trg_record_sandbox_deletion is AFTER UPDATE OF deleted_at, so a hard
//     DELETE writes no ledger row and there is no surviving "orphaned since"
//     timestamp anywhere. The object's LastModified is when the backup was
//     TAKEN, not when it was orphaned — ageing a reaper off it would delete a
//     backup taken in June that was orphaned this morning.
// firstSeenAt is that missing clock, and it only starts once we have observed
// the orphan. Everything else here exists so an operator can answer "whose is
// it, how big, and did anyone act on it" without a bucket listing.
export const orphanBackups = pgTable('orphan_backups', {
  // The S3 key, verbatim as listed. Primary key because the key IS the object
  // identity; sandboxId is derived from it and is not unique across prefixes.
  s3Key:            text('s3_key').primaryKey(),
  sandboxId:        text('sandbox_id').notNull(),
  bucket:           text('bucket'),
  sizeBytes:        bigint('size_bytes', { mode: 'number' }).notNull(),
  // Proved from billing_events (org_id is NOT NULL there and survives the
  // sandbox row); NULL when nothing proves ownership. Never operator-supplied.
  orgId:            text('org_id'),
  objectModifiedAt: timestamp('object_modified_at', { withTimezone: true }),
  firstSeenAt:      timestamp('first_seen_at', { withTimezone: true }).defaultNow().notNull(),
  lastSeenAt:       timestamp('last_seen_at', { withTimezone: true }).defaultNow().notNull(),
  // Set by the adopt path. An adopted object has a row again, so it must never
  // be reaped even if a later scan races the INSERT.
  adoptedAt:        timestamp('adopted_at', { withTimezone: true }),
  reapedAt:         timestamp('reaped_at', { withTimezone: true }),
}, (t) => ({
  sandboxIdx: index('orphan_backup_sandbox_idx').on(t.sandboxId),
}));

// ---------------------------------------------------------------------------
// Shadow usage export (OpenMeter). Observe-only: this table carries physical
// usage quantities to an external aggregator and never participates in
// pricing, credit, wallet, or enforcement decisions.
// ---------------------------------------------------------------------------

/** Transactional outbox for shadow usage export.
 *
 * A row is written inside the SAME transaction as native settlement, after the
 * cumulative claim advances, so an export record exists if and only if the
 * usage it describes actually committed. A rolled-back settlement leaves no row.
 *
 * Everything is carried BY VALUE and there are deliberately no foreign keys.
 * Native receipts (`billing_request_watermarks`) and raw rows (`billing_events`)
 * are archived past a replay fence; an outbox row must stay meaningful, and
 * stay deliverable, after its originating receipt is gone. It must also never
 * hold a receipt alive or block that archival.
 *
 * `quantity` is a DELTA, never a cumulative watermark. `payload` is frozen at
 * capture: a retry re-sends identical bytes and can never reprice, reattribute,
 * or retimestamp usage that already happened. No price, micros, wallet, or
 * ledger field belongs in this table. */
export const billingUsageOutbox = pgTable('billing_usage_outbox', {
  // The exported event identity, stable across every retry, and the dedup key
  // the aggregator sees. Shape: `<meter>:<settlement_ref>:<from>:<to>`, mirroring
  // the native credit idempotency key. The stream reference alone is NOT unique
  // (one stream settles many times), so both bounds are part of the identity.
  id:              text('id').primaryKey(),
  // Payload contract version. Frozen per row so a later contract change cannot
  // retroactively alter an event that is already pending delivery.
  schemaVersion:   integer('schema_version').notNull(),
  // Logical resource being metered ('requests'). Extensible to cpu/ram/storage
  // once those producers have a stable native settlement boundary.
  meter:           text('meter').notNull(),
  orgId:           text('org_id').notNull(),
  sandboxId:       text('sandbox_id').notNull(),
  userId:          text('user_id'),
  // Original usage time: the UTC hour the usage occurred in, not the time it
  // settled and not the time it is delivered. Late settlement keeps this value.
  usageTs:         timestamp('usage_ts', { withTimezone: true }).notNull(),
  // The delta settled by this one transaction. Strictly positive: a zero-delta
  // settlement short-circuits before the hook and writes nothing.
  quantity:        bigint('quantity', { mode: 'number' }).notNull(),
  unit:            text('unit').notNull(),
  // Native settlement reference, by value: the stream id whose cumulative claim
  // advanced from `settlementFrom` to `settlementTo` in this transaction.
  settlementRef:   text('settlement_ref').notNull(),
  settlementFrom:  bigint('settlement_from', { mode: 'number' }).notNull(),
  settlementTo:    bigint('settlement_to', { mode: 'number' }).notNull(),
  // The exact bytes to deliver, frozen at capture.
  payload:         jsonb('payload').notNull(),
  state:           text('state').notNull().default('pending'),
  // Definitive per-row rejections. Only these may ever lead to quarantine: an
  // aggregator outage is not any row's fault, however long it lasts.
  attempt:         integer('attempt').notNull().default(0),
  // Transport deferrals -- the counter the retry backoff actually escalates on.
  // It has to be separate from `attempt` precisely because `attempt` must not
  // advance on an outage; computing the backoff from `attempt` meant the curve
  // was never entered and a dead aggregator was retried at a flat ~1s. Reset to
  // zero on delivery.
  deferCount:      integer('defer_count').notNull().default(0),
  lastError:       text('last_error'),
  availableAt:     timestamp('available_at', { withTimezone: true }).defaultNow().notNull(),
  // Recoverable lease. A worker that dies mid-flight leaves an expired lease
  // that another worker may take over; no claim is permanent.
  leaseOwner:      text('lease_owner'),
  leaseExpiresAt:  timestamp('lease_expires_at', { withTimezone: true }),
  // When this row was FIRST handed to the network. The aggregator's
  // deduplication window starts here, not at the last attempt, so this is what
  // bounds safe replay: past the window a resend is a known double count rather
  // than an idempotent retry. `attempt` cannot stand in for it, because attempt
  // deliberately does not advance on transport failures.
  firstSentAt:     timestamp('first_sent_at', { withTimezone: true }),
  deliveredAt:     timestamp('delivered_at', { withTimezone: true }),
  createdAt:       timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt:       timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  // Delivery scan: pending/failed work that is due, oldest first.
  deliveryIdx:     index('billing_usage_outbox_delivery_idx').on(t.state, t.availableAt, t.createdAt),
  // Fair round-robin across tenants so one failing org cannot starve others.
  orgDeliveryIdx:  index('billing_usage_outbox_org_delivery_idx').on(t.state, t.orgId, t.availableAt),
  // Lease reaping: find claims whose owner died.
  leaseIdx:        index('billing_usage_outbox_lease_idx').on(t.state, t.leaseExpiresAt),
  // Reconciliation: native-vs-exported comparison by org and UTC period.
  reconcileIdx:    index('billing_usage_outbox_reconcile_idx').on(t.orgId, t.meter, t.usageTs),
  // THE BACKLOG PROBE'S INDEX, and the reason the ceiling can be sampled at all.
  //
  // `state <> 'delivered'` is not a range on any of the indexes above, so the
  // ceiling sample would have had to scan the whole table -- which, with
  // delivered rows retained, grows without bound while the thing being measured
  // does not. PARTIAL on exactly that predicate, so the sample reads only
  // undelivered rows: in steady state that is a handful of index entries, and
  // under a backlog it is bounded by the ceiling itself. Ordered by created_at
  // so "how old is the oldest undelivered row" is one index seek rather than a
  // scan.
  undeliveredIdx:  index('billing_usage_outbox_undelivered_idx').on(t.createdAt).where(sql`state <> 'delivered'`),
  // Retention's scan. Also partial, and on the complementary predicate: the
  // pruner looks only at delivered rows, and must never pay for the undelivered
  // ones it is forbidden to touch.
  retentionIdx:    index('billing_usage_outbox_retention_idx').on(t.deliveredAt).where(sql`state = 'delivered'`),
  stateCk:         check('billing_usage_outbox_state_ck', sql`${t.state} in ('pending', 'delivering', 'delivered', 'quarantined')`),
  attemptCk:       check('billing_usage_outbox_attempt_ck', sql`${t.attempt} >= 0`),
  deferCk:         check('billing_usage_outbox_defer_ck', sql`${t.deferCount} >= 0`),
  // The frozen payload must describe this row. jsonb does not preserve key
  // order, so "identical bytes" really means "identical event"; pin the two
  // fields a divergence would corrupt.
  payloadCk:       check('billing_usage_outbox_payload_ck', sql`${t.payload}->>'id' = ${t.id} and (${t.payload}->'data'->>'quantity')::bigint = ${t.quantity}`),
  // A delta of zero carries no information and must never be exported.
  quantityCk:      check('billing_usage_outbox_quantity_ck', sql`${t.quantity} > 0`),
  // The delta must equal the advance of the native cumulative claim.
  settlementCk:    check('billing_usage_outbox_settlement_ck', sql`${t.settlementFrom} >= 0 and ${t.settlementTo} > ${t.settlementFrom} and ${t.quantity} = ${t.settlementTo} - ${t.settlementFrom}`),
}));

/** Shadow capture that was deliberately skipped, and why.
 *
 * The outbox insert shares the native settlement transaction, so a full outbox
 * would fail the billing write with it. At the backlog ceiling capture sheds
 * instead, and this table is what keeps that honest: an interval with a row
 * here was NOT fully observed and must never be reported as matching, however
 * well the numbers happen to line up.
 *
 * One row per organization, meter and usage hour rather than one per skipped
 * settlement -- a per-settlement row would grow exactly like the thing being
 * shed. Because the shed quantity is summed rather than discarded, a row here
 * is also a coarse replayable source for the backfill that enabling the
 * integration otherwise has no way to produce. */
export const billingUsageExportGaps = pgTable('billing_usage_export_gaps', {
  orgId:           text('org_id').notNull(),
  meter:           text('meter').notNull(),
  usageTs:         timestamp('usage_ts', { withTimezone: true }).notNull(),
  shedQuantity:    bigint('shed_quantity', { mode: 'number' }).notNull(),
  shedSettlements: integer('shed_settlements').notNull(),
  reason:          text('reason').notNull(),
  firstShedAt:     timestamp('first_shed_at', { withTimezone: true }).defaultNow().notNull(),
  lastShedAt:      timestamp('last_shed_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk:              primaryKey({ columns: [t.orgId, t.meter, t.usageTs] }),
  quantityCk:      check('billing_usage_export_gaps_quantity_ck', sql`${t.shedQuantity} > 0 and ${t.shedSettlements} > 0`),
}));

/** What retention folded away, so pruning a delivered row does not destroy the
 *  evidence that it was delivered.
 *
 * Reconciliation compares three quantities for a period: what native committed,
 * what capture recorded, and what the aggregator reports. The middle one is read
 * from the outbox, so deleting delivered rows on age alone would make every old
 * period reconcile as a mismatch against its own history -- retention would have
 * manufactured the discrepancy it exists to keep cheap to detect.
 *
 * One row per organization, meter and usage hour, the same grain as the gap
 * table, and written in the SAME statement that removes the rows it summarises.
 * A row here means "these deliveries happened and their individual rows are
 * gone"; the ids are not kept, because an id list at this grain is the table
 * being pruned. Pending, delivering and quarantined rows are never summarised
 * and never pruned. */
export const billingUsageExportRollup = pgTable('billing_usage_export_rollup', {
  orgId:            text('org_id').notNull(),
  meter:            text('meter').notNull(),
  usageTs:          timestamp('usage_ts', { withTimezone: true }).notNull(),
  deliveredQuantity: bigint('delivered_quantity', { mode: 'number' }).notNull(),
  deliveredEvents:  bigint('delivered_events', { mode: 'number' }).notNull(),
  firstDeliveredAt: timestamp('first_delivered_at', { withTimezone: true }).notNull(),
  lastDeliveredAt:  timestamp('last_delivered_at', { withTimezone: true }).notNull(),
  prunedAt:         timestamp('pruned_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  pk:              primaryKey({ columns: [t.orgId, t.meter, t.usageTs] }),
  quantityCk:      check('billing_usage_export_rollup_quantity_ck', sql`${t.deliveredQuantity} > 0 and ${t.deliveredEvents} > 0`),
}));

// ── Settlement outbox: the regional half of a flush hands the global half over ──
//
// A flush (billingFinalize) advances the sandbox's watermark and writes its
// usage rows in the REGION's database. What that interval is worth — the
// period accrual and the credit debit — lives in the GLOBAL database
// (db/ownership.ts) and cannot share the transaction. So the flush records
// what it owes as one row here, keyed by the usage idempotency key (the same
// key the ledger dedups on), and billingSettlementShip moves it: right after
// the flush's own transaction commits when it owns one, otherwise the region's
// shipper loop. Shipping is at-least-once; the claims table below makes the
// global side apply exactly once.
// AUDIT ROWS THIS REGION OWES THE GLOBAL DATABASE.
//
// audit_events is global (db/ownership.ts). Security-relevant actions commit
// their audit row BEFORE the response — that guarantee is the point of the
// sync path in audit.ts. On a regional control plane a synchronous write to
// the home region is an ocean round trip on every create/stop/start/delete,
// and when that link is down it is a 5 s stall per call (measured on us-east
// 2026-09-17: create 50 s, stop 5.1 s with Frankfurt firewalled off).
//
// So the guarantee is kept where it is cheap: the row commits HERE, durably,
// in the regional database, and auditOutboxShip.ts moves it to the global
// audit_events under the region leader. The id is the audit event's own id,
// so shipping is idempotent (ON CONFLICT DO NOTHING) and a row can never be
// double-counted or lost by a retry.
export const auditOutbox = pgTable('audit_outbox', {
  /** The audit_events.id this row will become. */
  id:        text('id').primaryKey(),
  /** The full audit_events insert, as it will be written globally. */
  payload:   jsonb('payload').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  attempts:  integer('attempts').notNull().default(0),
  lastError: text('last_error'),
}, (t) => ({
  byCreated: index('audit_outbox_created_idx').on(t.createdAt),
}));

export const billingSettlementOutbox = pgTable('billing_settlement_outbox', {
  /** Unique per row. A debit row's key IS the ledger idempotency key, unchanged from the pre-outbox code. */
  key:         text('key').primaryKey(),
  /** Which writer produced it: 'flush' | 'sampler' | 'requests' | 'volume' | 'inference'. */
  kind:        text('kind').notNull(),
  /** What the global side applies: 'org' (period_org accrual) | 'user' (period_user accrual) | 'debit' (credit_ledger). */
  target:      text('target').notNull(),
  orgId:       text('org_id').notNull(),
  userId:      text('user_id'),
  sandboxId:   text('sandbox_id'),
  periodStart: timestamp('period_start', { withTimezone: true }).notNull(),
  micros:      bigint('micros', { mode: 'number' }).notNull(),
  settles:     integer('settles').notNull().default(1),
  /** debit rows only: also advance billing_usage_period_org.debited_micros (the accumulators sink is on). */
  bumpDebited: boolean('bump_debited').notNull().default(false),
  metadata:    jsonb('metadata'),
  createdAt:   timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  shippedAt:   timestamp('shipped_at', { withTimezone: true }),
  attempts:    integer('attempts').notNull().default(0),
  lastError:   text('last_error'),
  /** When a failed row is next due (billingSettlementShip backoff). NULL: due at created_at. */
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
}, (t) => ({
  pendingIdx: index('billing_settlement_outbox_pending_idx').on(t.createdAt).where(sql`${t.shippedAt} IS NULL`),
}));

// GLOBAL. One row per settlement key that has been applied to the period
// tables and the ledger. The INSERT ... ON CONFLICT DO NOTHING RETURNING on
// this table is the exactly-once gate for a shipment that is retried after a
// lost acknowledgement.
export const billingSettlementClaims = pgTable('billing_settlement_claims', {
  key:       text('key').primaryKey(),
  orgId:     text('org_id').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).defaultNow().notNull(),
});

// REGIONAL scratch state: small named values a region's workers own (the
// billing sampler's rotation cursor). app_config is a global table and a
// read-only copy outside the home region, so per-region state cannot live
// there.
// The ext4 features a volume writer's image carries that the host does not
// handle (vol/ext4Features.ts): one row per writer (a mount or a node replica)
// whose image carries any, kept current by its host's reports; none, no row.
export const volumeExt4Features = pgTable('volume_ext4_features', {
  volumeId:  text('volume_id').notNull(),
  mountId:   text('mount_id').notNull(),
  hostId:    text('host_id').notNull(),
  features:  text('features').array().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({ pk: primaryKey({ columns: [t.volumeId, t.mountId] }) }));

export const regionState = pgTable('region_state', {
  key:       text('key').primaryKey(),
  value:     jsonb('value').notNull(),
  updatedBy: text('updated_by'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});
// ── Volume metering ──────────────────────────────────────────────────────────
// See drizzle/migrations/0108_volume_metering.sql for the model. In short: one
// customer-facing product, one rate, quantity is provisioned capacity. Rows are
// written by database triggers on volumes (and, on old rows, the dropped volume_snapshots), never by the API,
// so a transition cannot be lost by a control-plane crash between the two.

/** One open row per resource while it is billable; closed on every change that
 *  moves the bill, and deleted once fully settled. */
// legacy: dropped in a later contract migration
export const volumeBillingIntervals = pgTable('volume_billing_intervals', {
  id:              bigserial('id', { mode: 'number' }).primaryKey(),
  orgId:           text('org_id').notNull().references(() => bauthOrganization.id),
  resourceId:      text('resource_id').notNull(),
  resourceKind:    text('resource_kind').notNull(),     // volume | volume_snapshot
  sourceKind:      text('source_kind').notNull(),       // volumes | volume_snapshots
  billableBytes:   bigint('billable_bytes', { mode: 'number' }).notNull(),
  startedAt:       timestamp('started_at', { withTimezone: true }).notNull(),
  endedAt:         timestamp('ended_at', { withTimezone: true }),
  settledThrough:  timestamp('settled_through', { withTimezone: true }).notNull(),
  lastAttemptAt:   timestamp('last_attempt_at', { withTimezone: true }).notNull(),
  // The billing event this interval is accumulating (migration 0165): the
  // settled slices since the last event, at one rate, inside one UTC day. The
  // meter writes a volume_billing_events row and clears these at a UTC day
  // boundary, a rate change, a gap, or the interval's end.
  eventFrom:          timestamp('event_from', { withTimezone: true }),
  eventTo:            timestamp('event_to', { withTimezone: true }),
  eventByteMs:        numeric('event_byte_ms').notNull().default('0'),
  eventRate:          numeric('event_rate'),
  eventMicros:        bigint('event_micros', { mode: 'number' }).notNull().default(0),
  eventDebitedMicros: bigint('event_debited_micros', { mode: 'number' }).notNull().default(0),
}, (t) => ({
  openUq:  uniqueIndex('volume_billing_intervals_open_uq').on(t.sourceKind, t.resourceId).where(sql`${t.endedAt} is null`),
  pending: index('volume_billing_intervals_pending_idx').on(t.lastAttemptAt, t.settledThrough, t.id),
}));

/** A close of an open interval that the meter held when the resource stopped
 *  billing (volume_billing_record, migration 0163). The meter, or the next
 *  locked change, ends the interval at ended_at and deletes the row. No foreign
 *  key: inserting one would take a key-share lock on the interval the meter
 *  holds FOR UPDATE, which is the wait this table exists to avoid. */
export const volumeBillingIntervalCloses = pgTable('volume_billing_interval_closes', {
  intervalId: bigint('interval_id', { mode: 'number' }).primaryKey(),
  endedAt:    timestamp('ended_at', { withTimezone: true }).notNull(),
});

/**
 * A sandbox's scratch disk (PTXP v2 P1, docs/internal/ptxp-v2.md §2-§3): a
 * sparse file on ONE host's data root (<data root>/scratch/<sandbox id>.img),
 * attached as a second virtio-blk disk (serial pt-scratch) and mounted at
 * /scratch. Never versioned, never replicated: a host loss or an eviction
 * loses it and the sandbox rebuilds it. One row per sandbox; `id` is the
 * sandbox id (the volume meter keys every resource by `id`).
 *
 * state: pending (asked for, no host has reported the file yet), present
 * (the host that holds it last reported it), evicted (that host dropped it:
 * 7 days stopped, disk pressure, or the sandbox started elsewhere; the next
 * boot makes a new empty one), deleted (its sandbox is deleted).
 *
 * Billed by the volume meter (volume_billing_record, resource_kind 'scratch')
 * on allocated_bytes while state = 'present'.
 */
export const sandboxScratchDisks = pgTable('sandbox_scratch_disks', {
  id:             text('id').primaryKey(),             // the sandbox id
  orgId:          text('org_id').notNull().references(() => bauthOrganization.id),
  createdBy:      text('created_by'),
  sizeGb:         integer('size_gb').notNull(),
  hostId:         text('host_id'),
  state:          text('state').notNull().default('pending'),
  allocatedBytes: bigint('allocated_bytes', { mode: 'number' }).notNull().default(0),
  createdAt:      timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  reportedAt:     timestamp('reported_at', { withTimezone: true }),
  updatedAt:      timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  stateCk: check('sandbox_scratch_disks_state_ck', sql`${t.state} in ('pending','present','evicted','deleted')`),
  sizeCk:  check('sandbox_scratch_disks_size_ck', sql`${t.sizeGb} between 1 and 400`),
  hostIdx: index('sandbox_scratch_disks_host_idx').on(t.hostId).where(sql`${t.state} in ('pending','present')`),
}));

/** Frozen settings at a moment. Settlement reads the epoch covering the slice,
 *  so changing a price never reprices history. */
// legacy: dropped in a later contract migration
export const volumeBillingConfigEpochs = pgTable('volume_billing_config_epochs', {
  id:          bigserial('id', { mode: 'number' }).primaryKey(),
  effectiveAt: timestamp('effective_at', { withTimezone: true }).notNull(),
  settings:    jsonb('settings').notNull(),
}, (t) => ({
  timeIdx: index('volume_billing_config_epochs_time_idx').on(t.effectiveAt, t.id),
}));

/** One receipt per resource per UTC day. cost_numerator holds byte-milliseconds
 *  exactly, so settling a day in several passes cannot drift; amount_micros is
 *  its floor and is the only figure ever debited. */
// legacy: dropped in a later contract migration
export const volumeBillingUsage = pgTable('volume_billing_usage', {
  orgId:               text('org_id').notNull().references(() => bauthOrganization.id),
  resourceId:          text('resource_id').notNull(),
  resourceKind:        text('resource_kind').notNull(),
  usageDay:            text('usage_day').notNull(),     // YYYY-MM-DD, UTC
  costNumerator:       numeric('cost_numerator').notNull(),
  chargeableNumerator: numeric('chargeable_numerator').notNull(),
  gibHours:            numeric('gib_hours').notNull(),
  exactMicros:         numeric('exact_micros').notNull(),
  chargeableMicros:    numeric('chargeable_micros').notNull(),
  amountMicros:        bigint('amount_micros', { mode: 'number' }).notNull(),
  debitedMicros:       bigint('debited_micros', { mode: 'number' }).notNull(),
  /** False once a day was built from anything but one contiguous run at one
   *  size and one price — where an invoice dispute starts. */
  uniform:             boolean('uniform').notNull(),
  lastBytes:           bigint('last_bytes', { mode: 'number' }).notNull(),
  lastRate:            numeric('last_rate').notNull(),
  startedAt:           timestamp('started_at', { withTimezone: true }).notNull(),
  settledThrough:      timestamp('settled_through', { withTimezone: true }).notNull(),
}, (t) => ({
  pk:     primaryKey({ columns: [t.orgId, t.resourceKind, t.resourceId, t.usageDay] }),
  orgDay: index('volume_billing_usage_org_day_idx').on(t.orgId, t.usageDay),
  dayIdx: index('volume_billing_usage_day_idx').on(t.usageDay),
}));

/** REGIONAL. One immutable billing event per stored resource per UTC day (or
 *  shorter, at a price change or the resource's end), written by the volume
 *  meter in the transaction that settles it (volumeMetering.ts, migration
 *  0165). GET /v1/billing/events serves these beside billing_events, so a
 *  customer re-billing from the feed sees volumes, scratch disks and worker
 *  storage. Never read by the spend readers: volume_billing_usage stays their
 *  source, so nothing is counted twice. */
export const volumeBillingEvents = pgTable('volume_billing_events', {
  id:              text('id').primaryKey(),               // vbe_<interval id>_<started_at ms>
  orgId:           text('org_id').notNull(),
  resourceKind:    text('resource_kind').notNull(),       // volume | volume_snapshot | scratch | worker_storage
  resourceId:      text('resource_id').notNull(),
  resourceName:    text('resource_name'),
  region:          text('region'),
  billableBytes:   bigint('billable_bytes', { mode: 'number' }).notNull(),
  startedAt:       timestamp('started_at', { withTimezone: true }).notNull(),
  endedAt:         timestamp('ended_at', { withTimezone: true }).notNull(),
  gibHours:        numeric('gib_hours').notNull(),
  unitPriceMicros: numeric('unit_price_micros').notNull(),  // µ$ per GiB-hour
  amountMicros:    bigint('amount_micros', { mode: 'number' }).notNull(),
  debitedMicros:   bigint('debited_micros', { mode: 'number' }).notNull(),
  ts:              timestamp('ts', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  orgTs: index('volume_billing_events_org_ts_idx').on(t.orgId, t.ts, t.id),
}));

/** REGIONAL. The bytes a Worker's object-storage folder holds
 *  (orgs/<org>/workers/<worker>/ at the bucket root), measured by listing it
 *  (workerStorageMeter.ts). Billed by the volume meter at the volume rate
 *  (volume_billing_record, resource_kind 'worker_storage', migration 0165)
 *  while gone_at is NULL. `id` is `<org>/<worker>`. */
export const workerStorageUsage = pgTable('worker_storage_usage', {
  id:          text('id').primaryKey(),
  orgId:       text('org_id').notNull(),
  worker:      text('worker').notNull(),
  storedBytes: bigint('stored_bytes', { mode: 'number' }).notNull().default(0),
  objects:     integer('objects').notNull().default(0),
  measuredAt:  timestamp('measured_at', { withTimezone: true }).notNull(),
  goneAt:      timestamp('gone_at', { withTimezone: true }),
}, (t) => ({
  orgIdx: index('worker_storage_usage_org_idx').on(t.orgId),
}));

/** REGIONAL. Work Platinum does and absorbs, per org per UTC day: host commands
 *  (derivations, merges, node-share replicas, boots, their failures and
 *  retries) and the volume block sweep. Internal only, never billed: it makes
 *  a runaway (a derivation re-enqueued every 45 s for 5 h) visible on
 *  GET /v1/admin/billing/internal-costs. org_id '' = not attributable. */
export const orgInternalCosts = pgTable('org_internal_costs', {
  orgId:     text('org_id').notNull(),
  usageDay:  text('usage_day').notNull(),   // YYYY-MM-DD, UTC
  source:    text('source').notNull(),      // host_command | vol_gc
  op:        text('op').notNull(),
  outcome:   text('outcome').notNull(),
  events:    integer('events').notNull().default(0),
  retries:   integer('retries').notNull().default(0),
  runSecs:   numeric('run_secs').notNull().default('0'),
  units:     bigint('units', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  pk:     primaryKey({ columns: [t.orgId, t.usageDay, t.source, t.op, t.outcome] }),
  dayIdx: index('org_internal_costs_day_idx').on(t.usageDay),
}));

// One row per named-model inference request (api/inference.ts routeModel):
// which upstream served it, every attempt on the way (failover trail), latency,
// tokens, what Platinum charged and what the upstream cost. Internal only — the
// /admin inference panel and capacity planning for our own GPUs read it; no
// caller ever sees the upstream. No prompt or response content is stored.
// Regional (written by the serving region's control plane, like billing_events),
// written once per request off the response path, kept 90 days
// (inferenceRequests.ts INFERENCE_REQUEST_RETENTION_DAYS).
export const inferenceRequests = pgTable('inference_requests', {
  id: text('id').primaryKey(),
  ts: timestamp('ts', { withTimezone: true }).notNull(),
  orgId: text('org_id').notNull(),
  userId: text('user_id'),
  apiKeyId: text('api_key_id'),
  model: text('model').notNull(),
  stream: boolean('stream').notNull(),
  // served | request_error | failed | aborted | unavailable
  status: text('status').notNull(),
  httpStatus: integer('http_status').notNull(),
  // The upstream that served it ('morph' | 'zen' | 'openrouter' | 'self:<name>'); null when none did.
  upstream: text('upstream'),
  attempts: integer('attempts').notNull(),
  // [{ upstream, outcome, status?, ms }] in order.
  trail: jsonb('trail').notNull(),
  ttftMs: integer('ttft_ms'),
  totalMs: integer('total_ms'),
  inputTokens: bigint('input_tokens', { mode: 'number' }).notNull().default(0),
  cachedInputTokens: bigint('cached_input_tokens', { mode: 'number' }).notNull().default(0),
  outputTokens: bigint('output_tokens', { mode: 'number' }).notNull().default(0),
  // Token counts estimated (no usage reported: abort or upstream error mid-stream).
  estimated: boolean('estimated').notNull().default(false),
  chargeMicros: doublePrecision('charge_micros').notNull().default(0),
  upstreamCostMicros: doublePrecision('upstream_cost_micros').notNull().default(0),
  region: text('region'),
  // sha256 of the caller's session affinity key, truncated: groups a
  // conversation's requests without storing the key.
  sessionHash: text('session_hash'),
  errorClass: text('error_class'),
  // Hot-path timings in ms from arrival: { middleware, parse, gate, prep,
  // upstreamHeaders, peek, ttft } (api/inference.ts Phases). Internal only.
  phases: jsonb('phases'),
}, (t) => ({
  tsIdx: index('inference_requests_ts_idx').on(t.ts),
  orgTsIdx: index('inference_requests_org_ts_idx').on(t.orgId, t.ts),
}));
