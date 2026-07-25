// Platinum — control plane Postgres schema (Drizzle).
// Reference: BUILD.md §7.3.
//
// Auth schema (user / org / session / etc.) lives in src/auth/schema.ts and
// is owned by Better Auth. Everything that used to live here as `users`,
// `orgs`, `org_members`, `org_invites`, `user_sessions`, `password_resets`
// was migrated to bauth_* in migrations/bauth_cutover.sql.

import { pgTable, text, integer, bigint, jsonb, timestamp, primaryKey, index, uniqueIndex, boolean } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { bauthOrganization, bauthUser } from '../auth/schema';

export const apiKeys = pgTable('api_keys', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // Attribution: which user minted this key. Null = system-issued.
  userId: text('user_id').references(() => bauthUser.id, { onDelete: 'set null' }),
  prefix: text('prefix').notNull().unique(),
  hash: text('hash').notNull(),
  scopes: jsonb('scopes').notNull().$type<string[]>(),
  name: text('name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  // Optional expiry — NULL means never expires. Enforced in authenticate().
  expiresAt: timestamp('expires_at', { withTimezone: true }),
});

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

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  region: text('region').notNull(),
  zone: text('zone').notNull(),
  publicIp: text('public_ip').notNull(),
  internalIp: text('internal_ip'),
  state: text('state').notNull(), // registering | ready | draining | quarantined | gone
  cpuTotal: integer('cpu_total').notNull(),
  ramTotalMb: integer('ram_total_mb').notNull(),
  diskTotalGb: integer('disk_total_gb').notNull(),
  cpuAllocated: integer('cpu_allocated').notNull().default(0),
  ramAllocatedMb: integer('ram_allocated_mb').notNull().default(0),
  diskAllocatedGb: integer('disk_allocated_gb').notNull().default(0),
  lastHeartbeat: timestamp('last_heartbeat', { withTimezone: true }).notNull(),
  agentVersion: text('agent_version'),
  metadata: jsonb('metadata').$type<{ dataRoot?: string; gpuTotal?: number }>().default({}),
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
  // CP-computed reachability of THIS host's vsock-rpc proxy (CP->host:18048,
  // the path exec/files use). Written ONLY by the hostHealth probe — a
  // dedicated column, not metadata, because the heartbeat full-replaces
  // metadata every 5s and would clobber it. NULL = not yet probed (treated as
  // reachable; heartbeat still gates liveness). The scheduler excludes hosts
  // where this is false, so a network-partitioned-but-heartbeating host stops
  // receiving sandboxes.
  proxyReachable: boolean('proxy_reachable'),
  proxyCheckedAt: timestamp('proxy_checked_at', { withTimezone: true }),
  // Reflink/CoW capability probe + auto-rootfs-sizing capability (2026-07-25,
  // report-only foundation). Dedicated columns for the SAME reason as
  // proxyReachable above: heartbeat/register bodies are handled by code that
  // REPLACES hosts.metadata wholesale every ~5s (see /heartbeat's
  // `upd.metadata = md` write in api/hosts.ts) — any capability flag stored
  // inside metadata gets clobbered on the very next beat. A dedicated column
  // sidesteps that class of bug entirely.
  //
  // Both are TRI-STATE: NULL = UNKNOWN (host-agent predates this field, or
  // hasn't probed yet this boot) — never coerced to false. Populated ONLY
  // when the corresponding field is present in the heartbeat/register body;
  // absent leaves the column (and thus the UNKNOWN state) untouched.
  //
  // reflinkSupported: whether this host's data-root filesystem supports
  // copy-on-write reflinks (cp --reflink=auto is a real fast path, not a
  // silent full copy). reflinkProbeError carries the probe's failure detail
  // when known (advisory free text, never parsed by the CP).
  reflinkSupported:   boolean('reflink_supported'),
  reflinkProbeError:  text('reflink_probe_error'),
  // autoRootfsSizing: whether this host-agent can auto-size a template's
  // rootfs from actual on-disk usage instead of trusting the caller-declared
  // size_mb. NULL/false hosts keep the existing declared-size behaviour.
  // Currently INERT: nothing schedules or routes on this yet — see
  // api/templates.ts pickHealthyBuildHost's PT_ROUTE_AUTOSIZE-gated
  // predicate (defaulted off; flipping it on before any host reports true
  // would be a total build outage, since zero hosts currently report it).
  autoRootfsSizing:   boolean('auto_rootfs_sizing'),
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
  manifestSha256:   text('manifest_sha256'),         // integrity check for manifest JSON
  chunkSize:        integer('chunk_size'),           // bytes; null = legacy, expected 1048576 for chunked
  totalSizeBytes:   bigint('total_size_bytes', { mode: 'number' }), // source rootfs byte count
  chunkCount:       integer('chunk_count'),          // total chunks in manifest
  // Measured on-disk rootfs size in bytes, once a build reports it (P8 size
  // recording, 2026-07-25). NULL = unknown / not yet reported — distinct
  // from totalSizeBytes above, which is CAS-chunked-manifest-specific and
  // only ever populated for templates that went through S3 chunking.
  // rootfsSizeBytes is reported directly by the build itself (a stat() right
  // after the rootfs is created) regardless of whether chunking happened, so
  // legacy host-pinned templates get a size too. INERT today: nothing reads
  // this for scheduling/capacity yet. See the ratify guard in
  // POST /:id/commands/complete (api/hosts.ts) — a later failed re-ratify of
  // the same template (e.g. a failed CAS upload) must never null-overwrite a
  // good stat-based size a prior successful build already recorded.
  rootfsSizeBytes:  bigint('rootfs_size_bytes', { mode: 'number' }),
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
  secretEnc: jsonb('secret_enc').$type<{ n: string; c: string }>(),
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
  lastActivityAt:    timestamp('last_activity_at', { withTimezone: true }),
  // Default language for /run-code (python | bash | node). Falls back to "python".
  language:          text('language'),
  // Per-sandbox env vars exported to /etc/environment in the guest at boot.
  envVars:           jsonb('env_vars').$type<Record<string, string>>().default({}),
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
  snapRefsSidecarKey:    text('snap_refs_sidecar_key'),     // vms/<sbx>/sidecar.tar
  snapRefsUploadedAt:    timestamp('snap_refs_uploaded_at', { withTimezone: true }),
  // Monotonic version number bumped on every /stop. The /internal/hosts/:hostId
  // /sandboxes/:sbxId/snap-refs endpoint bumps this atomically when the source
  // host reports its S3 upload completed — that's the moment a new snap is
  // "the current truth." Replicas in sandbox_replicas reference the
  // snap_version they hold; the /resume scheduler picks a peer whose
  // recorded snap_version matches sandboxes.snap_version so we never
  // restore from a stale warm copy when a newer one exists.
  snapVersion: bigint('snap_version', { mode: 'number' }).notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  startedAt: timestamp('started_at', { withTimezone: true }),
  stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
}, (t) => ({
  orgStateIdx:    index('sbx_org_state_idx').on(t.orgId, t.state),
  hostStateIdx:   index('sbx_host_state_idx').on(t.hostId, t.state),
  forkedFromIdx:  index('sbx_forked_from_idx').on(t.forkedFromId),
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
  // One live VM per (host, vsock_cid): the cid-collision guard.
  hostVsockCidUniq: uniqueIndex('sandboxes_host_vsock_cid_uniq').on(t.hostId, t.vsockCid).where(sql`${t.deletedAt} is null and ${t.vsockCid} is not null`),
  // One live name per org. Partial (deleted_at is null) so a name frees up when
  // its sandbox is destroyed — reusable once destroyed.
  // NULL names are unconstrained (many sandboxes can be nameless).
  orgNameUniq: uniqueIndex('sandboxes_org_name_uniq').on(t.orgId, t.name).where(sql`${t.deletedAt} is null and ${t.name} is not null`),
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
// Simple queue: one row per command, status transitions: pending → in_progress → done|failed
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

export const volumes = pgTable('volumes', {
  id: text('id').primaryKey(),
  orgId: text('org_id').notNull().references(() => bauthOrganization.id),
  // ON DELETE SET NULL: a soft-deleted volume still references its host
  // via FK; SET NULL keeps the audit row intact when the host is removed.
  // Live volumes block the host delete via the API handler's volume_count check.
  hostId: text('host_id').references(() => hosts.id, { onDelete: 'set null' }),  // null until first attach
  sizeGb: integer('size_gb').notNull(),
  backingType: text('backing_type').notNull().default('local_nvme'), // 'local_nvme' | 'scaleway_sbs'
  backingPath: text('backing_path'),                                   // /var/platinum/data/volumes/<id>.ext4 once allocated
  state: text('state').notNull(),                                      // 'pending' | 'available' | 'attached' | 'deleted'
  attachedTo: text('attached_to').references(() => sandboxes.id, { onDelete: 'set null' }),
  // Guest-side device path the host-agent picked when hot-attaching (e.g.
  // /dev/vdb). Stored so /detach knows what to umount + which CH disk id
  // to remove.
  attachedDevicePath: text('attached_device_path'),
  attachedAt: timestamp('attached_at', { withTimezone: true }),
  mountPath: text('mount_path').default('/mnt/data'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
});

export const snapshots = pgTable('snapshots', {
  id: text('id').primaryKey(),
  sandboxId: text('sandbox_id').notNull().references(() => sandboxes.id, { onDelete: 'cascade' }),
  manifestKey: text('manifest_key').notNull(),
  manifestSignature: text('manifest_signature').notNull(),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
  uniqueBytes: bigint('unique_bytes', { mode: 'number' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  sbxIdx: index('snapshots_sandbox_idx').on(t.sandboxId, t.createdAt),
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
export const billingCustomers = pgTable('billing_customers', {
  orgId:            text('org_id').primaryKey().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  stripeCustomerId: text('stripe_customer_id').notNull().unique('billing_customers_stripe_customer_id_key'),
  email:            text('email'),
  createdAt:        timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// The org's live credit balance (µ$). Absent row == zero balance. auto_topup_*
// columns are scaffolding for the phase-2 off-session recharge; v1 only stores
// the settings (the actual charge is not wired yet).
export const creditAccounts = pgTable('credit_accounts', {
  orgId:                    text('org_id').primaryKey().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  balanceMicros:            bigint('balance_micros', { mode: 'number' }).notNull().default(0),
  autoTopupEnabled:         boolean('auto_topup_enabled').notNull().default(false),
  autoTopupThresholdMicros: bigint('auto_topup_threshold_micros', { mode: 'number' }),
  autoTopupAmountMicros:    bigint('auto_topup_amount_micros', { mode: 'number' }),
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
// balance for audit. stripe_event_id is UNIQUE — it is the webhook-idempotency
// guard: a redelivered Stripe event can't double-grant because the INSERT
// conflicts. NULL for usage rows (no Stripe event drives them).
export const creditLedger = pgTable('credit_ledger', {
  id:                 text('id').primaryKey(),
  orgId:              text('org_id').notNull().references(() => bauthOrganization.id, { onDelete: 'cascade' }),
  amountMicros:       bigint('amount_micros', { mode: 'number' }).notNull(),
  balanceAfterMicros: bigint('balance_after_micros', { mode: 'number' }).notNull(),
  type:               text('type').notNull(), // 'purchase' | 'usage' | 'grant' | 'refund' | 'topup'
  description:        text('description'),
  stripeEventId:      text('stripe_event_id').unique('credit_ledger_stripe_event_id_key'),
  metadata:           jsonb('metadata').$type<Record<string, unknown>>().default({}),
  createdAt:          timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  orgTimeIdx: index('credit_ledger_org_time_idx').on(t.orgId, t.createdAt.desc().nullsFirst()),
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
export const appConfig = pgTable('app_config', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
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
