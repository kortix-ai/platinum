// ERASE AN ARCHIVED ORG'S CUSTOMER DATA BY DAY 90 (Kortix DPA Section 6).
//
// The promise: "After the affected Services end … absent instructions, Kortix
// must delete Customer Personal Data. Active-system deletion must finish within
// 90 days after termination", and the customer may ask for a return within 30
// days of the end. Before this file that was false. Deleting an org ARCHIVES
// it (auth/index.ts softDeleteOrganization writes org_tombstones); the
// reconciler only STOPPED its sandboxes (reapTombstonedOrgs); everything else
// stayed, and several stores never expired at all.
//
// THE TIMELINE. Day 0 is org_tombstones.deleted_at. Days 0-30 are the return
// window (ERASURE_GRACE_DAYS, a constant: a grace a knob can shorten under
// pressure is not a grace). From day 30 the region leader erases the org a
// bounded batch at a time; every step is either immediate or waits on a
// bounded clock (a host's delete command, at most HOST_GONE_DAYS for a host
// that stopped answering; the billing close-out; the 7-day settle of a deleted
// volume), so a healthy region finishes in days, well
// inside day 90. An org still not erased at day 80 is logged as OVERDUE every
// pass, with what is left, so a stuck erasure is never silent.
//
// WHAT IS ERASED (rows deleted, objects deleted; nothing soft-deleted):
//   in every region, its own copies:
//     sandboxes: the rows, env vars (scrubbed at once), the host's VM dir and
//       snapshot dirs (sandbox.delete, snapshot.delete), durable snapshots,
//       and in object storage the archive tarball, the backup, the snapshot
//       manifests and EVERY generation under vms/<sandbox>/ (sandboxes the
//       org lost before day 30 too: rowlessSandboxSweep, from the deletion
//       ledger). Their CAS chunks are shared by content hash, so they are
//       released, not deleted: the CAS sweep moves a chunk no live manifest
//       names to chunks-trash/ (one full pass is alerted when it takes longer
//       than storage.cas_sweep_max_pass_days, 7), and while this mode is on the
//       trash purge deletes it 7 days later (casGC.ts). That last step runs on
//       the sweep's clock, not this job's: the org is marked erased when its
//       manifests are gone, not when every chunk byte is.
//     sandbox_schedules (their commands), sandbox_secret_bindings,
//       sandbox_idempotency_keys, sandbox_spawn_admissions
//     volumes: deleted through vol/service.ts deleteVolume, then, 7 days after
//       the last one (past the block sweep's 48 h window), every object under
//       vol/<org>/ and the rows (commits and their metadata and uploads, tags,
//       node replicas, merge jobs, subimages, redactions, barriers, sources and
//       their runs, S3 object records, snapshots, attachments, write leases and
//       quota reservations cascade; mounts, pending commits and blocks, recipe
//       writes, commit intents, org usage and rate rows are deleted first or
//       after), volume_chunk_refs, volume_chunks, volume_directory,
//       volume_cache_entries
//     templates: this region's copy of each template's files
//       (<prefix>/templates/<id>/, never outside it, and never a key another
//       template still names: a template derived from it keeps its manifest),
//       its template_regions rows, and its host dirs (template.evict, unless a
//       live template shares the dir; template.drop_snapshot)
//     browsers: recordings (objects and rows), browsers rows and their events
//       (browser_events cascades),
//       CAPTCHA solves. A browser's downloads live on its sandbox's disk.
//     runners: the org's runner_* rows (installations, repos, runs, jobs, VMs,
//       spawn failures, abuse flags, test analytics, metrics, sticky disks,
//       cache entries and policy, images). The shared actions cache's objects
//       expire on the cache nodes' 7-day default retention once the org's
//       policy row is gone (apps/runner-cache replicate.ts sweep).
//     app_vms and app_runtime (the apps' VMs and health) once every sandbox is
//       ended, app_deployments (their env snapshots), then the files of static sites:
//       every object under <prefix>/static-sites/<installation>/ of the org's
//       static-bundles/<org>/ (uploads) and apps/sites/<org>/ (files), and the
//       app_sites rows
//       (app_site_files cascade); the apps' alerts (app_alert_events, app_alert_state) and cron jobs (app_crons,
//       app_cron_runs); app_log_target_state;
//       git_connections; orphan_backups of the org (the objects, then
//       the rows)
//     what signing in through a client left (bauth_oauth_consent, its refresh
//       and access tokens): the org's own, and anybody's through a client of
//       the org. Left over where the home region was first: orphanSignInSweep
//   in the home region only, the global rows:
//     api_keys (with their cache invalidations), webhooks and their
//     deliveries, org_secrets and every version, chatgpt_logins, agent_profiles, oidc_trusts, apps,
//     the sign-in clients of the org (bauth_oauth_client: people of other orgs
//     cannot sign in through them any more either),
//     browser_profiles (and their archive objects, through
//     browsers/profiles.ts deleteProfile; an archive in a bucket this region
//     holds no credentials for stays, unreadable, its sealed data key deleted
//     with the row), browser_credentials, app_pull_requests, app_projects, app_log_targets,
//     browser_signing_keys, browser_extensions, browser_site_routes,
//     sealed_profile_tombstones, bauth_invitation, bauth_member, the org as
//     the active org of its members' sessions (bauth_session.active_organization_id,
//     cleared, found through the members before they go: the session is its
//     user's, not the org's), the org's logo and
//     every metadata key a tenant can write, and the templates (renamed,
//     deprecated and scrubbed at once, deleted once no sandbox row names them
//     and this region's copies are gone). Each region records the org's
//     template ids before the rows can go (org_erasures.templates), and under
//     this switch also deletes its copy of any template whose row is gone
//     (orphanTemplateCopySweep), so a region that never saw the rows still
//     cleans up.
//
// WHAT IS KEPT, and why (the org's own records as a controller, DPA Section 1,
// or records with their own retention):
//   bauth_organization: the row every financial table names (ON DELETE NO
//     ACTION, on purpose). Its name and slug are the billing identity on the
//     invoices; logo and tenant metadata are erased (above). The keys that
//     carry platform authority (system, internal, gpuEnabled, postpaid) stay.
//   org_tombstones (the archive record and its email, the billing contact),
//     org_suspensions (enforcement history), org_erasures (this evidence).
//   Money and metering: credit_accounts, credit_ledger, billing_customers,
//     billing_invoices, billing_orders, billing_payment_methods, topup_attempts,
//     billing_refund_requests, billing_notifications, billing_promotion_*,
//     billing_tier_grants, billing_milestone_claims, org_auto_tier,
//     user_spend_limits, stripe_webhook_events, referrals/referral_*,
//     billing_events, billing_usage_* , billing_settlement_*,
//     billing_request_journal/watermarks, sandbox_billing_watermark,
//     sandbox_egress_hourly/cursor, volume_billing_*, worker_storage_usage,
//     org_internal_costs, sandbox_scratch_disks (a scratch disk's metering
//     record; the file itself goes with the sandbox), inference_requests
//     (metering only, no prompt or output, its own 90-day retention).
//   audit_events and audit_outbox: the audit log keeps its own per-org
//     retention (limits.audit_max_age_days), and this job's own events are in it.
//   regional_create_generations: permanent opaque fencing identities (org,
//     operation, generation, resource id, closure time; no request/response or
//     credentials). Removing one could reopen a paused old generation. This
//     internal protocol has no public create callers yet.
//   sandbox_deletions: the trigger-written ledger of every tombstone (ids,
//     states, keys; no content), the record of what this job destroyed.
//   capacity_samples, admin_*_hourly: aggregate operational counters (no
//     content) under their own retention.
//   host_commands of the erased sandboxes: deleted by the ghost-command reaper
//     (ghostCommands.ts) once their sandbox rows are gone.
//   runner_trace_spans: a job's start timings, deleted by their own 14-day
//     retention (runners/trace.ts); the org's jobs stopped at day 0.
//   runner_webhook_deliveries: GitHub's delivery ids, kinds and actions, no
//     payload and no names; and no index on org_id to find them by.
//   bauth_user, bauth_account, bauth_user_avatar: a member's own account, not the
//     org's. A person signs in once and may belong to other orgs; deleting the
//     org's membership rows (above) is what ends their link to it. A user
//     closes their own account through the account deletion path.
//
// WHAT IT CANNOT ERASE (and therefore never marks erased): a legacy volume
//   (local disk image, object-FUSE or JuiceFS, driver <> 'vold') and the rows
//   of those retired engines that hold it (juicefs_*, shared_volume_rw_*, which
//   reference it ON DELETE RESTRICT). Nothing in the control plane can reach
//   their bytes; an operator imports or retires each (vol/service.ts). An org holding one stays 'erasing' with
//   legacy_volumes > 0 in org_erasures.remaining, and turns OVERDUE at day 80.
//
// THE SWITCH: storage.org_erasure = off | dry_run | on, default off, read every
// pass. dry_run writes only its own org_erasures row (state 'planned', the
// counts in `remaining`) and one log line per org. on erases.
//
// SAFETY. Only an org whose tombstone is at least 30 days old is picked, and
// that is re-read from the GLOBAL database (never a replica that may have
// stopped applying) before every step; an org restored meanwhile is left
// alone. The warm-pool builder org is never picked. Every statement of the
// per-org steps names the org. One control plane works an org at a time: a
// claim on its org_erasures row (the leader lease's compare-and-set,
// leader.ts), renewed before every step, and a pass that lost it stops. Object
// prefixes are built only from ids that match ^[A-Za-z0-9_-]{6,128}$, and a
// listed key is deleted only if it starts with the prefix asked for. Each step
// runs on its own: one failing is recorded (org_erasures.last_error) and the
// others still run. Every step is idempotent, so a pass killed half way resumes
// on the next. Bounded: storage.org_erasure_orgs_per_pass orgs per 10-minute
// pass and, per org per pass, SANDBOX_BATCH sandboxes, OBJECT_BATCH objects
// across all steps, TEMPLATES_PER_PASS templates and ROW_BATCH rows per table.
//
// THE OTHER LEAKS (item 3 of the DPA work: stores that kept data past 90 days
// whatever the org's state) are in the section of that name below; they run
// under the same switch, on every org, and each holds an object at least the
// 30 days the purge already gives a deleted sandbox's objects.
import { sql, type SQL } from 'drizzle-orm';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
// NAMESPACE imports for the database and config modules (storageLeakReap.ts
// explains): route suites mock './db/client' and './config' with partial stubs.
import * as dbClient from './db/client';
import * as dbGlobalMod from './db/global';
import * as config from './config';
import { isHomeRegion, PT_REGION } from './cpRegion';
import { s3Cfg, peerS3Cfg, makeClient, type S3Cfg } from './s3';
import { auditRaw } from './audit';
import { orgSitesPrefix, siteHome } from './apps/siteStore';
import { orgUploadsPrefix } from './apps/siteUpload';

// ── constants ────────────────────────────────────────────────────────────────

/** The return window: no erasure starts before an org has been archived this long. */
export const ERASURE_GRACE_DAYS = 30;
/** The DPA's deadline for active-system deletion. */
export const ERASURE_DEADLINE_DAYS = 90;
/** Past this, an org not yet erased is logged OVERDUE on every pass. */
export const ERASURE_OVERDUE_DAYS = 80;
/** A deleted volume's objects are left to the block sweep for this long, then
 *  whatever is left under vol/<org>/ is deleted outright. */
export const VOLUME_SETTLE_DAYS = 7;
/** Never erased, whatever its tombstone says: the CP's own warm-pool builder org (seedBaker.ts). */
const NEVER_ERASED = ['org_pool_warm_internal'];
/** bauth_organization.metadata keys only the platform writes (auth/index.ts RESERVED_ORG_METADATA_KEYS). */
export const PLATFORM_METADATA_KEYS = ['system', 'internal', 'gpuEnabled', 'postpaid'] as const;

/** A host silent this long no longer holds up the purge of a sandbox it was told to delete. */
export const HOST_GONE_DAYS = 7;

const SANDBOX_BATCH = 200;
const OBJECT_BATCH = 2000;
const ROW_BATCH = 5000;
const VOLUME_BATCH = 50;
const CLAIM_TTL_S = 15 * 60;
const LOOP_EVERY_MS = 10 * 60_000;
const ORPHAN_SWEEP_EVERY_MS = 24 * 3600_000;

const SELF = `${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`;

/** One text[] bind parameter, every element quoted and escaped (reconciler.ts textArray). */
const textArray = (xs: string[]): SQL => sql`${`{${xs.map((x) => `"${x.replace(/["\\]/g, '\\$&')}"`).join(',')}}`}::text[]`;

/** Background work runs on the control pool, behind no request. */
const db = { execute: (q: SQL): Promise<any[]> => (((dbClient as any).dbControl ?? dbClient.db) as any).execute(q) };
const gdb = (): any => (dbGlobalMod as any).dbGlobal ?? (dbClient as any).db;

// ── the switch ───────────────────────────────────────────────────────────────

export type ErasureMode = 'off' | 'dry_run' | 'on';

/** storage.org_erasure. Anything unreadable or unknown is OFF: fail closed. */
export function orgErasureMode(): ErasureMode {
  let v: string;
  try { v = config.cfgString(config.K.ORG_ERASURE); } catch { return 'off'; }
  return v === 'on' || v === 'dry_run' ? v : 'off';
}

function orgsPerPass(): number {
  try { return Math.max(1, Math.min(100, Math.floor(config.cfgNumber(config.K.ORG_ERASURE_ORGS_PER_PASS)))); }
  catch { return 5; }
}

// ── object storage, with a seam ──────────────────────────────────────────────

/** What the erasure needs from object storage. Deleting a missing key is success. */
export type ErasureStore = {
  /** The bucket this control plane writes, and the key prefix it writes under ('' or e.g. 'prod'). */
  own: { bucket: string; prefix: string } | null;
  canDelete(bucket: string): boolean;
  /** At most `max` keys under `prefix`, and whether more remain. */
  list(bucket: string, prefix: string, max: number): Promise<{ keys: string[]; more: boolean }>;
  /** Deletes each key; returns the keys that could not be deleted. */
  delete(bucket: string, keys: string[]): Promise<string[]>;
};

let storeOverride: ErasureStore | null | undefined;
/** Test seam: a fake bucket (null = no object storage). */
export function __setOrgErasureStoreForTest(s: ErasureStore | null | undefined): void { storeOverride = s; }

function s3Store(): ErasureStore | null {
  const cfgs = [s3Cfg(), peerS3Cfg()].filter((c): c is S3Cfg => !!c);
  if (!cfgs.length) return null;
  const clients = new Map<string, any>();
  const client = (bucket: string) => {
    const cfg = cfgs.find((c) => c.bucket === bucket);
    if (!cfg) throw new Error(`no credentials for bucket ${bucket}`);
    if (!clients.has(bucket)) clients.set(bucket, makeClient(cfg));
    return clients.get(bucket);
  };
  const own = cfgs[0]!;
  return {
    own: { bucket: own.bucket, prefix: own.prefix },
    canDelete: (bucket) => cfgs.some((c) => c.bucket === bucket),
    async list(bucket, prefix, max) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const page: any = await client(bucket).list({ prefix, maxKeys: Math.min(1000, max - keys.length), continuationToken: token });
        for (const c of (page?.contents ?? [])) if (c?.key) keys.push(String(c.key));
        token = page?.isTruncated ? page?.nextContinuationToken : undefined;
      } while (token && keys.length < max);
      return { keys, more: !!token };
    },
    async delete(bucket, keys) {
      const failed: string[] = [];
      const c = client(bucket);
      for (let i = 0; i < keys.length; i += 8) {
        await Promise.all(keys.slice(i, i + 8).map(async (k) => {
          try { await c.delete(k); } catch (e: any) {
            failed.push(k);
            console.warn(`[org-erasure] delete ${bucket}/${k}: ${e?.message ?? e}`);
          }
        }));
      }
      return failed;
    },
  };
}

function erasureStore(): ErasureStore | null {
  return storeOverride !== undefined ? storeOverride : s3Store();
}

// ── key layout (pure, tested) ────────────────────────────────────────────────

/** An id safe to put in an object prefix: no slash, no dot, no empty string. A
 *  prefix built from anything else could name a parent directory. */
export function safeIdForPrefix(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{6,128}$/.test(id);
}
const joinPrefix = (prefix: string, rest: string) => (prefix ? `${prefix.replace(/\/+$/, '')}/${rest}` : rest);

/** Every vms/<id>/ directory a sandbox's objects may live under: the one its
 *  own snapshot keys name (hosts may write under another PT_S3_PREFIX than this
 *  control plane) and this control plane's own. Each ends in `/<id>/`. */
export function sandboxVmsPrefixes(id: string, keys: Array<string | null | undefined>, ownPrefix: string): string[] {
  if (!safeIdForPrefix(id)) return [];
  const out = new Set<string>([joinPrefix(ownPrefix, `vms/${id}/`)]);
  for (const k of keys) {
    if (!k) continue;
    const i = k.indexOf(`vms/${id}/`);
    if (i >= 0 && (i === 0 || k[i - 1] === '/')) out.add(k.slice(0, i) + `vms/${id}/`);
  }
  return [...out];
}

/** <prefix>/vol/<org>/: every object of every volume of one org (vol/s3.ts orgPrefix). */
export function orgVolumePrefix(orgId: string, ownPrefix: string): string | null {
  return safeIdForPrefix(orgId) ? joinPrefix(ownPrefix, `vol/${orgId}/`) : null;
}

/** What the org uploaded for static sites, and their files, in this installation's folder of the bucket (apps/siteStore.ts). */
export async function orgStaticSitePrefixes(orgId: string, ownPrefix: string): Promise<string[]> {
  if (!safeIdForPrefix(orgId)) return [];
  const home = await siteHome();
  return [orgUploadsPrefix(orgId), orgSitesPrefix(orgId)].map((p) => joinPrefix(ownPrefix, home + p));
}

/** <prefix>/templates/<id>/: a template's files in a region's bucket. */
export function templateDirPrefix(templateId: string, ownPrefix: string): string | null {
  return safeIdForPrefix(templateId) ? joinPrefix(ownPrefix, `templates/${templateId}/`) : null;
}

// ── the inventory: what is left, by kind ─────────────────────────────────────

type Kind = { kind: string; count: (org: string) => SQL };
const byOrg = (table: string, col = 'org_id') => (org: string) =>
  sql`(SELECT count(*) FROM ${sql.raw(table)} WHERE ${sql.raw(col)} = ${org})`;

/** Rows each region erases from its own database. */
export const REGIONAL_KINDS: Kind[] = [
  { kind: 'sandboxes', count: byOrg('sandboxes') },
  { kind: 'sandboxes_live', count: (o) => sql`(SELECT count(*) FROM sandboxes WHERE org_id = ${o} AND deleted_at IS NULL)` },
  { kind: 'durable_snapshots', count: (o) => sql`(SELECT count(*) FROM snapshots ds JOIN sandboxes sb ON sb.id = ds.sandbox_id WHERE sb.org_id = ${o} AND ds.durable)` },
  { kind: 'sandbox_schedules', count: byOrg('sandbox_schedules') },
  { kind: 'sandbox_secret_bindings', count: byOrg('sandbox_secret_bindings') },
  { kind: 'sandbox_idempotency_keys', count: byOrg('sandbox_idempotency_keys') },
  { kind: 'sandbox_spawn_admissions', count: byOrg('sandbox_spawn_admissions') },
  { kind: 'volumes', count: (o) => sql`(SELECT count(*) FROM volumes WHERE org_id = ${o} AND driver = 'vold')` },
  { kind: 'legacy_volumes', count: (o) => sql`(SELECT count(*) FROM volumes WHERE org_id = ${o} AND driver IS DISTINCT FROM 'vold')` },
  { kind: 'volume_cache_entries', count: byOrg('volume_cache_entries') },
  { kind: 'volume_chunk_refs', count: byOrg('volume_chunk_refs') },
  { kind: 'volume_chunks', count: byOrg('volume_chunks') },
  // The volume side tables that do not cascade from volumes.
  { kind: 'volume_commit_intents', count: byOrg('volume_commit_intents') },
  { kind: 'volume_pending_blocks', count: byOrg('volume_pending_blocks') },
  { kind: 'volume_pending_commits', count: (o) => sql`(SELECT count(*) FROM volume_pending_commits
      WHERE volume_id IN (SELECT id FROM volumes WHERE org_id = ${o}))` },
  { kind: 'volume_recipe_writes', count: (o) => sql`(SELECT count(*) FROM volume_recipe_writes
      WHERE commit_id IN (SELECT c.id FROM volume_commits c JOIN volumes v ON v.id = c.volume_id WHERE v.org_id = ${o}))` },
  { kind: 'volume_org_usage', count: byOrg('volume_org_usage') },
  { kind: 'local_volume_rate_events', count: byOrg('local_volume_rate_events') },
  { kind: 'shared_volume_rate_events', count: byOrg('shared_volume_rate_events') },
  { kind: 'shared_volume_usage_reconciliation', count: byOrg('shared_volume_usage_reconciliation') },
  { kind: 'template_regions', count: (o) => sql`(SELECT count(*) FROM template_regions tr JOIN templates t ON t.id = tr.template_id WHERE t.org_id = ${o})` },
  { kind: 'browsers', count: byOrg('browsers') },
  { kind: 'browser_recordings', count: byOrg('browser_recordings') },
  { kind: 'browser_captcha_solves', count: byOrg('browser_captcha_solves') },
  { kind: 'app_deployments', count: byOrg('app_deployments') },
  { kind: 'app_sites', count: byOrg('app_sites') },
  { kind: 'app_alert_events', count: byOrg('app_alert_events') },
  { kind: 'app_alert_state', count: byOrg('app_alert_state') },
  { kind: 'app_log_target_state', count: byOrg('app_log_target_state') },
  { kind: 'app_crons', count: byOrg('app_crons') },
  { kind: 'app_cron_runs', count: byOrg('app_cron_runs') },
  { kind: 'git_connections', count: byOrg('git_connections') },
  { kind: 'orphan_backups', count: byOrg('orphan_backups') },
];

/** runner_* rows, children before parents (FK order: results → cases/uploads, leases → disks, repos → installations). */
const RUNNER_TABLES = [
  'runner_test_results', 'runner_test_cases', 'runner_test_uploads', 'runner_test_tokens', 'runner_test_settings',
  'runner_metric_points', 'runner_abuse_flags', 'runner_spawn_failures',
  'runner_vms', 'runner_jobs', 'runner_runs', 'runner_sticky_leases',
  'runner_sticky_disks', 'runner_repos', 'runner_installations', 'runner_cache_entries',
  'runner_cache_repo_stats', 'runner_cache_policies', 'runner_images',
] as const;
for (const t of RUNNER_TABLES) REGIONAL_KINDS.push({ kind: t, count: byOrg(t) });

/** What names an app and not its org: found through the org's apps, and through its releases once the home region has deleted those. */
const APP_TABLES = ['app_vms', 'app_runtime'] as const;
const appsOf = (org: string) => sql`(SELECT id FROM apps WHERE org_id = ${org} UNION SELECT app_id FROM app_deployments WHERE org_id = ${org})`;
for (const t of APP_TABLES) REGIONAL_KINDS.push({ kind: t, count: (o) => sql`(SELECT count(*) FROM ${sql.raw(t)} WHERE app_id IN ${appsOf(o)})` });

/** What signing in through a client leaves, in each region's own tables (db/globalWrites.ts): for the org, or for anybody through a client of the org. */
const SIGN_IN_TABLES = ['bauth_oauth_access_token', 'bauth_oauth_refresh_token', 'bauth_oauth_consent'] as const;
const signInsOf = (org: string) => sql`(reference_id = ${org} OR client_id IN (SELECT client_id FROM bauth_oauth_client WHERE reference_id = ${org}))`;
for (const t of SIGN_IN_TABLES) REGIONAL_KINDS.push({ kind: t, count: (o) => sql`(SELECT count(*) FROM ${sql.raw(t)} WHERE ${signInsOf(o)})` });

const tenantMetadataSql = (col: SQL) => sql`(jsonb_typeof(${col}) = 'object' AND EXISTS (
  SELECT 1 FROM jsonb_object_keys(${col}) k(key) WHERE k.key <> ALL(${`{${PLATFORM_METADATA_KEYS.join(',')}}`}::text[])))`;

/** Rows the home region erases from the global database. */
export const GLOBAL_KINDS: Kind[] = [
  { kind: 'api_keys', count: byOrg('api_keys') },
  { kind: 'webhook_create_receipts', count: byOrg('webhook_create_receipts') },
  { kind: 'webhooks', count: byOrg('webhooks') },
  // Through the webhook (webhook_deliveries_hook_idx): webhook_deliveries has no
  // index on org_id, and a delivery outlives no webhook (ON DELETE CASCADE).
  { kind: 'webhook_deliveries', count: (o) => sql`(SELECT count(*) FROM webhook_deliveries
      WHERE webhook_id IN (SELECT id FROM webhooks WHERE org_id = ${o}))` },
  { kind: 'chatgpt_logins', count: byOrg('chatgpt_logins') },
  { kind: 'agent_profiles', count: byOrg('agent_profiles') },
  { kind: 'org_secrets', count: byOrg('org_secrets') },
  { kind: 'oidc_trusts', count: byOrg('oidc_trusts') },
  { kind: 'bauth_oauth_client', count: byOrg('bauth_oauth_client', 'reference_id') },
  { kind: 'apps', count: byOrg('apps') },
  { kind: 'app_pull_requests', count: byOrg('app_pull_requests') },
  { kind: 'app_projects', count: byOrg('app_projects') },
  { kind: 'app_log_targets', count: byOrg('app_log_targets') },
  { kind: 'browser_profiles', count: byOrg('browser_profiles') },
  { kind: 'browser_credentials', count: byOrg('browser_credentials') },
  { kind: 'browser_signing_keys', count: byOrg('browser_signing_keys') },
  { kind: 'browser_extensions', count: byOrg('browser_extensions') },
  { kind: 'browser_site_routes', count: byOrg('browser_site_routes') },
  { kind: 'sealed_profile_tombstones', count: byOrg('sealed_profile_tombstones') },
  { kind: 'invitations', count: byOrg('bauth_invitation', 'organization_id') },
  { kind: 'members', count: byOrg('bauth_member', 'organization_id') },
  // Through the members (bauth_session_user_idx): bauth_session has no index on
  // the active org. Counted, and cleared, before the members are deleted.
  { kind: 'sessions_active_org', count: (o) => sql`(SELECT count(*) FROM bauth_session
      WHERE user_id IN (SELECT user_id FROM bauth_member WHERE organization_id = ${o})
        AND active_organization_id = ${o})` },
  { kind: 'org_profile', count: (o) => sql`(SELECT count(*) FROM bauth_organization
      WHERE id = ${o} AND (logo IS NOT NULL OR ${tenantMetadataSql(sql`metadata`)}))` },
  { kind: 'templates', count: byOrg('templates') },
  // Managed PI: a session's journaled history and blob index go through its
  // session (neither has an org_id), then the sessions, versions and agents.
  { kind: 'agent_session_events', count: (o) => sql`(SELECT count(*) FROM agent_session_events
      WHERE session_id IN (SELECT id FROM agent_sessions WHERE org_id = ${o}))` },
  { kind: 'agent_session_blobs', count: (o) => sql`(SELECT count(*) FROM agent_session_blobs
      WHERE session_id IN (SELECT id FROM agent_sessions WHERE org_id = ${o}))` },
  { kind: 'agent_sessions', count: byOrg('agent_sessions') },
  { kind: 'agent_versions', count: byOrg('agent_versions') },
  { kind: 'agents', count: byOrg('agents') },
];

async function countKinds(handle: { execute: (q: SQL) => Promise<any> }, kinds: Kind[], orgId: string): Promise<Record<string, number>> {
  const cols = sql.join(kinds.map((k) => sql`${k.count(orgId)}::bigint AS ${sql.identifier(k.kind)}`), sql`, `);
  const [row] = await handle.execute(sql`SELECT ${cols}`) as any[];
  const out: Record<string, number> = {};
  for (const k of kinds) out[k.kind] = Number(row?.[k.kind] ?? 0);
  return out;
}

/** What is left of an org in this region's database, and, in the home region, in the global one. */
export async function orgErasureInventory(orgId: string, opts: { home?: boolean } = {}): Promise<Record<string, number>> {
  const home = opts.home ?? isHomeRegion();
  const out = await countKinds(db, REGIONAL_KINDS, orgId);
  if (home) Object.assign(out, await countKinds(gdb(), GLOBAL_KINDS, orgId));
  return out;
}

// ── eligibility, claim, release ──────────────────────────────────────────────

const graceCutoff = sql`now() - make_interval(days => ${ERASURE_GRACE_DAYS})`;

const neverErased = sql`${`{${NEVER_ERASED.join(',')}}`}::text[]`;

/** Archived at least ERASURE_GRACE_DAYS ago, not the builder org, not yet erased
 *  (or archived again after it was), not claimed by another control plane.
 *  Least recently worked first, so a stuck org cannot starve the others.
 *  The tombstones are read from the GLOBAL database, never a regional replica:
 *  a replica that stopped applying (the us-east slot was lost twice) would not
 *  show an operator's restore. org_tombstones holds one row per deleted org. */
async function pickEligible(limit: number): Promise<Array<{ orgId: string; archivedAt: Date }>> {
  const due = await gdb().execute(sql`
    SELECT org_id, deleted_at FROM org_tombstones
     WHERE deleted_at < ${graceCutoff} AND org_id <> ALL(${neverErased})`) as any[];
  if (!due.length) return [];
  const ids = due.map((r) => String(r.org_id));
  const seen = new Map<string, any>();
  for (const r of await db.execute(sql`
      SELECT org_id, state, erased_at, claim_expires_at, last_pass_at FROM org_erasures
       WHERE org_id = ANY(${textArray(ids)})`)) seen.set(String(r.org_id), r);
  const now = Date.now();
  return due
    .map((t) => ({ orgId: String(t.org_id), archivedAt: new Date(t.deleted_at), e: seen.get(String(t.org_id)) }))
    .filter(({ archivedAt, e }) => !e
      || ((e.state !== 'erased' || archivedAt.getTime() > new Date(e.erased_at).getTime())
          && (!e.claim_expires_at || new Date(e.claim_expires_at).getTime() < now)))
    .sort((a, b) => (a.e?.last_pass_at ? new Date(a.e.last_pass_at).getTime() : -Infinity)
                  - (b.e?.last_pass_at ? new Date(b.e.last_pass_at).getTime() : -Infinity)
                  || a.archivedAt.getTime() - b.archivedAt.getTime())
    .slice(0, limit)
    .map(({ orgId, archivedAt }) => ({ orgId, archivedAt }));
}

/** Still archived and past the grace, read now from the global database. The
 *  check every step repeats. A global database out of reach throws: no erasure
 *  runs on an answer it could not read. */
async function stillArchived(orgId: string): Promise<boolean> {
  const rows = await gdb().execute(sql`
    SELECT 1 FROM org_tombstones WHERE org_id = ${orgId} AND deleted_at < ${graceCutoff}
       AND org_id <> ALL(${neverErased})`) as any[];
  return rows.length > 0;
}

type Claimed = { state: 'planned' | 'erasing' | 'erased'; startedAt: Date | null; erased: Record<string, number> };

/** The org's row, claimed for this process; null when another holds it. An org
 *  erased before and archived again since is re-armed ('planned'). */
async function claim(orgId: string, archivedAt: Date, mode: 'dry_run' | 'on', self: string): Promise<Claimed | null> {
  const rows = await db.execute(sql`
    INSERT INTO org_erasures (org_id, archived_at, mode, claimed_by, claim_expires_at)
    VALUES (${orgId}, ${archivedAt.toISOString()}::timestamptz, ${mode}, ${self}, now() + make_interval(secs => ${CLAIM_TTL_S}))
    ON CONFLICT (org_id) DO UPDATE
       SET claimed_by = EXCLUDED.claimed_by,
           claim_expires_at = EXCLUDED.claim_expires_at,
           archived_at = EXCLUDED.archived_at,
           state = CASE WHEN org_erasures.state = 'erased' AND EXCLUDED.archived_at > org_erasures.erased_at
                        THEN 'planned' ELSE org_erasures.state END,
           started_at = CASE WHEN org_erasures.state = 'erased' AND EXCLUDED.archived_at > org_erasures.erased_at
                             THEN NULL ELSE org_erasures.started_at END
     WHERE org_erasures.claim_expires_at IS NULL
        OR org_erasures.claim_expires_at < now()
        OR org_erasures.claimed_by = EXCLUDED.claimed_by
    RETURNING state, started_at, erased`);
  const r = rows[0];
  if (!r) return null;
  return { state: r.state, startedAt: r.started_at ? new Date(r.started_at) : null, erased: (r.erased ?? {}) as Record<string, number> };
}

async function release(orgId: string, self: string, patch: SQL): Promise<void> {
  await db.execute(sql`
    UPDATE org_erasures SET ${patch}, claimed_by = NULL, claim_expires_at = NULL,
           last_pass_at = now(), passes = passes + 1
     WHERE org_id = ${orgId} AND claimed_by = ${self}`);
}

// ── the erase steps ──────────────────────────────────────────────────────────

type Ctx = {
  orgId: string;
  home: boolean;
  startedAt: Date;
  /** The claimer: every guard renews the claim, and stops the pass if it was lost. */
  self: string;
  store: ErasureStore | null;
  /** Objects this pass may still delete across all steps (OBJECT_BATCH at the start). */
  budget: number;
  erased: Record<string, number>;
  /** Objects found and deleted this pass, by kind. A kind is done when a pass finds none. */
  objects: Record<string, number>;
  /** Why the org is not done, beyond the row counts. */
  blocked: Record<string, number>;
  /** Left on purpose, never blocking: an object another org's template still names. */
  kept: Record<string, number>;
};
const bump = (m: Record<string, number>, k: string, n: number) => { if (n) m[k] = (m[k] ?? 0) + n; };
class Restored extends Error {}
class ClaimLost extends Error {}
/** Before every step: the org is still archived past the grace (read from the
 *  global database), and this control plane still holds its claim, renewed. */
async function guard(ctx: Ctx): Promise<void> {
  if (!await stillArchived(ctx.orgId)) throw new Restored(`org ${ctx.orgId} is no longer archived past the grace`);
  const held = await db.execute(sql`
    UPDATE org_erasures SET claim_expires_at = now() + make_interval(secs => ${CLAIM_TTL_S})
     WHERE org_id = ${ctx.orgId} AND claimed_by = ${ctx.self} RETURNING 1`);
  if (!held.length) throw new ClaimLost(`org ${ctx.orgId}: claim lost to another control plane`);
}

/** Delete keys in one bucket, counting them; false when any could not be deleted. */
async function deleteObjects(ctx: Ctx, kind: string, bucket: string, keys: string[]): Promise<boolean> {
  if (!keys.length) return true;
  if (!ctx.store) return true;                         // no object storage here: nothing was written
  if (!ctx.store.canDelete(bucket)) { bump(ctx.blocked, `${kind}_foreign_bucket`, keys.length); return false; }
  const failed = await ctx.store.delete(bucket, keys);
  ctx.budget -= keys.length;
  bump(ctx.objects, kind, keys.length - failed.length);
  bump(ctx.erased, kind, keys.length - failed.length);
  if (failed.length) bump(ctx.blocked, `${kind}_delete_failed`, failed.length);
  return failed.length === 0;
}

/** List and delete everything under a prefix, a page at a time. True when the
 *  prefix was found empty or emptied completely this call. */
async function deletePrefix(ctx: Ctx, kind: string, bucket: string, prefix: string, keep: (key: string) => boolean = () => false): Promise<boolean> {
  if (!ctx.store) return true;
  if (!ctx.store.canDelete(bucket)) { bump(ctx.blocked, `${kind}_foreign_bucket`, 1); return false; }
  if (ctx.budget <= 0) { bump(ctx.blocked, 'object_budget_spent', 1); return false; }
  const { keys, more } = await ctx.store.list(bucket, prefix, ctx.budget);
  // The listing is the proof: never delete a key outside the prefix it was asked for.
  const inside = keys.filter((k) => k.startsWith(prefix));
  const kept = inside.filter(keep);
  bump(ctx.kept, `${kind}_shared`, kept.length);
  const ok = await deleteObjects(ctx, kind, bucket, inside.filter((k) => !keep(k)));
  return ok && !more;
}

/** Bounded DELETE of one org's rows from one table. */
async function deleteRows(handle: { execute: (q: SQL) => Promise<any> }, ctx: Ctx, table: string, col = 'org_id', kind = table): Promise<number> {
  const rows = await handle.execute(sql`
    DELETE FROM ${sql.raw(table)} WHERE ctid IN (
      SELECT ctid FROM ${sql.raw(table)} WHERE ${sql.raw(col)} = ${ctx.orgId} LIMIT ${ROW_BATCH})
    RETURNING 1`) as any[];
  bump(ctx.erased, kind, rows.length);
  return rows.length;
}

// 1. Sandboxes: tombstone the live ones and tell their hosts to delete them.
async function softDeleteSandboxes(ctx: Ctx): Promise<void> {
  await guard(ctx);
  // DESTROY(org-erasure): the org's owner deleted the org at least 30 days ago
  // and the DPA's deletion is due; env vars are scrubbed with the tombstone.
  const rows = await db.execute(sql`
    UPDATE sandboxes SET deleted_at = NOW(), state = 'deleted', env_vars = '{}'::jsonb
     WHERE id IN (SELECT id FROM sandboxes WHERE org_id = ${ctx.orgId} AND deleted_at IS NULL LIMIT ${SANDBOX_BATCH})
       AND org_id = ${ctx.orgId} AND deleted_at IS NULL
     RETURNING id, host_id`);
  if (!rows.length) return;
  await db.execute(sql`UPDATE sandbox_secret_bindings SET revoked_at = now()
                        WHERE org_id = ${ctx.orgId} AND revoked_at IS NULL`);
  const { enqueueHostCommand } = await import('./hostCommandPolicy');
  for (const r of rows) {
    if (!r.host_id) continue;
    await enqueueHostCommand({
      destroys: 'org-erasure',
      hostId: r.host_id, sandboxId: r.id, op: 'sandbox.delete', payload: { sandboxId: r.id },
    }).catch((e: any) => console.warn(`[org-erasure] ${ctx.orgId}: sandbox.delete for ${r.id} not enqueued: ${e?.message ?? e}`));
  }
  bump(ctx.erased, 'sandboxes_tombstoned', rows.length);
}

// 2. Durable snapshots outlive their sandbox on purpose (snapshotsDurable.ts):
//    settle each one's bill and delete its row in one transaction, then tell
//    its host to remove the dir (the same steps as DELETE …/snapshots/:id).
async function deleteDurableSnapshots(ctx: Ctx): Promise<void> {
  await guard(ctx);
  const rows = await db.execute(sql`
    SELECT ds.id, ds.sandbox_id, COALESCE(ds.host_id, sb.host_id) AS holder
      FROM snapshots ds JOIN sandboxes sb ON sb.id = ds.sandbox_id
     WHERE sb.org_id = ${ctx.orgId} AND ds.durable
     LIMIT ${SANDBOX_BATCH}`);
  if (!rows.length) return;
  const { snapshotSettleCtx, settleSnapshotTx } = await import('./snapshotMetering');
  const { shipKeys } = await import('./billingSettlementShip');
  const { enqueueHostCommand } = await import('./hostCommandPolicy');
  const meterCtx = await snapshotSettleCtx([ctx.orgId]);
  const control = ((dbClient as any).dbControl ?? dbClient.db) as any;
  for (const d of rows) {
    const keys: string[] = await control.transaction(async (tx: any) => {
      const owed = meterCtx ? await settleSnapshotTx(tx, d.id, Date.now(), meterCtx) : [];
      await tx.execute(sql`DELETE FROM snapshots WHERE id = ${d.id}`);
      return owed;
    });
    if (keys.length) await shipKeys(keys).catch(() => {});
    if (d.holder) {
      await enqueueHostCommand({ hostId: d.holder, sandboxId: d.sandbox_id, op: 'snapshot.delete',
        payload: { sandboxId: d.sandbox_id, snapshotId: d.id } }).catch(() => {});
    }
    bump(ctx.erased, 'durable_snapshots', 1);
  }
}

// 3. Sandbox rows: once the host has deleted the box and its bill is closed,
//    every object it stored, then the row (snapshots, replicas and volume
//    attachments cascade). Objects first: a row is the only pointer to them.
async function purgeSandboxRows(ctx: Ctx): Promise<void> {
  await guard(ctx);
  // Ready rows only, so rows still waiting can never crowd the batch out.
  // A host that has not answered for HOST_GONE_DAYS will not run its command:
  // its disk is out of reach, and if it ever comes back its jail and snapshot
  // reapers drop the dirs whose rows are gone.
  const hostBusy = sql`EXISTS (SELECT 1 FROM host_commands hc JOIN hosts h ON h.id = hc.host_id
      WHERE hc.sandbox_id = s.id AND hc.status IN ('pending', 'in_progress')
        AND h.last_heartbeat > now() - make_interval(days => ${HOST_GONE_DAYS}))`;
  const billOpen = sql`EXISTS (SELECT 1 FROM sandbox_billing_watermark w WHERE w.sandbox_id = s.id AND w.finalized_at IS NULL)`;
  const durable = sql`EXISTS (SELECT 1 FROM snapshots ds WHERE ds.sandbox_id = s.id AND ds.durable)`;
  const [w] = await db.execute(sql`
    SELECT count(*) FILTER (WHERE ${hostBusy})::int AS host, count(*) FILTER (WHERE ${billOpen})::int AS bill,
           count(*) FILTER (WHERE ${durable})::int AS durable
      FROM sandboxes s WHERE s.org_id = ${ctx.orgId} AND s.deleted_at IS NOT NULL`);
  bump(ctx.blocked, 'sandbox_waiting_host', Number(w?.host ?? 0));
  bump(ctx.blocked, 'sandbox_waiting_billing', Number(w?.bill ?? 0));
  bump(ctx.blocked, 'sandbox_waiting_durable_snapshot', Number(w?.durable ?? 0));
  const rows = await db.execute(sql`
    SELECT s.id, s.archive_s3_key, s.archive_s3_bucket, s.backup_s3_key, s.backup_s3_bucket,
           s.snap_refs_bucket, s.snap_refs_rootfs_key, s.snap_refs_mem_key, s.snap_refs_sidecar_key,
           s.snap_refs_descriptor_key, s.snap_refs_mem_dropped_key
      FROM sandboxes s
     WHERE s.org_id = ${ctx.orgId} AND s.deleted_at IS NOT NULL
       AND NOT ${hostBusy} AND NOT ${billOpen} AND NOT ${durable}
     ORDER BY s.deleted_at
     LIMIT ${SANDBOX_BATCH}`);
  const own = ctx.store?.own ?? null;
  const ready: string[] = [];
  for (const r of rows) {
    if (ctx.budget <= 0) { bump(ctx.blocked, 'sandbox_next_pass', 1); continue; }
    let ok = true;
    const byBucket = new Map<string, string[]>();
    const add = (bucket: string | null, key: string | null) => {
      if (!key) return;
      const b = bucket ?? own?.bucket;
      if (!b) return;
      byBucket.set(b, [...(byBucket.get(b) ?? []), key]);
    };
    add(r.archive_s3_bucket, r.archive_s3_key);
    add(r.backup_s3_bucket, r.backup_s3_key);
    const snapKeys = [r.snap_refs_rootfs_key, r.snap_refs_mem_key, r.snap_refs_sidecar_key, r.snap_refs_descriptor_key, r.snap_refs_mem_dropped_key];
    for (const k of snapKeys) add(r.snap_refs_bucket, k);
    for (const [bucket, keys] of byBucket) ok = (await deleteObjects(ctx, 'sandbox_objects', bucket, keys)) && ok;
    // Every generation the host ever wrote for it, not only the current one.
    if (own) {
      const snapBucket = (r.snap_refs_bucket as string | null) ?? own.bucket;
      for (const p of sandboxVmsPrefixes(r.id, snapKeys, own.prefix)) {
        ok = (await deletePrefix(ctx, 'sandbox_objects', snapBucket, p)) && ok;
        if (snapBucket !== own.bucket && p === joinPrefix(own.prefix, `vms/${r.id}/`)) {
          ok = (await deletePrefix(ctx, 'sandbox_objects', own.bucket, p)) && ok;
        }
      }
    }
    if (ok) ready.push(r.id); else bump(ctx.blocked, 'sandbox_objects_left', 1);
  }
  if (!ready.length) return;
  await guard(ctx);
  const { legacyHeldSql, clearLegacyHoldersSql } = await import('./reconciler');
  const control = ((dbClient as any).dbControl ?? dbClient.db) as any;
  // As the reconciler's purge does: the retired JuiceFS rows that hold a
  // sandbox, children first, in a savepoint; then the rows.
  const purgeIds = async (ids: string[]): Promise<number> => control.transaction(async (tx: any) => {
    const arr = textArray(ids);
    const [h] = await tx.execute(legacyHeldSql(arr)) as any[];
    if (h?.held) {
      try { await tx.transaction(async (sp: any) => { for (const stmt of clearLegacyHoldersSql(arr)) await sp.execute(stmt); }); }
      catch (e: any) { console.warn(`[org-erasure] ${ctx.orgId}: legacy rows holding ${ids.join(',')}: ${e?.message ?? e}`); }
    }
    await tx.execute(sql`DELETE FROM sandbox_secret_bindings WHERE sandbox_id = ANY(${arr})`);
    await tx.execute(sql`DELETE FROM sandbox_schedules WHERE sandbox_id = ANY(${arr})`);
    return (await tx.execute(sql`
      DELETE FROM sandboxes WHERE id = ANY(${arr}) AND org_id = ${ctx.orgId} AND deleted_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM snapshots ds WHERE ds.sandbox_id = sandboxes.id AND ds.durable)
      RETURNING id`) as any[]).length;
  });
  try {
    bump(ctx.erased, 'sandboxes', await purgeIds(ready));
  } catch (e: any) {
    if ((e?.code ?? e?.cause?.code) !== '23503') throw e;
    // A reference nobody named holds a row: one at a time, so the rest go, and say which.
    for (const id of ready) {
      try { bump(ctx.erased, 'sandboxes', await purgeIds([id])); }
      catch (e1: any) {
        if ((e1?.code ?? e1?.cause?.code) !== '23503') throw e1;
        bump(ctx.blocked, 'sandbox_row_held', 1);
        console.warn(`[org-erasure] ${ctx.orgId}: sandbox ${id} held by ${e1?.constraint_name ?? e1?.cause?.constraint_name ?? 'a RESTRICT reference'}`);
      }
    }
  }
}

// 4. Browsers: recordings (objects, then rows), CAPTCHA solves, then each
//    browser row whose sandbox row is gone (its events cascade).
async function eraseBrowsers(ctx: Ctx): Promise<void> {
  await guard(ctx);
  const { eraseRecording, purgeChunks } = await import('./browsers/recordingCollect');
  const live = await db.execute(sql`SELECT id FROM browser_recordings WHERE org_id = ${ctx.orgId} AND deleted_at IS NULL LIMIT ${SANDBOX_BATCH}`);
  for (const r of live) await eraseRecording(String(r.id)).catch((e: any) => console.warn(`[org-erasure] recording ${r.id}: ${e?.message ?? e}`));
  const left = await db.execute(sql`
    SELECT r.id, r.bucket FROM browser_recordings r
     WHERE r.org_id = ${ctx.orgId} AND r.deleted_at IS NOT NULL
       AND EXISTS (SELECT 1 FROM browser_recording_chunks c WHERE c.recording_id = r.id) LIMIT ${SANDBOX_BATCH}`);
  for (const r of left) {
    const n = await purgeChunks(String(r.id), String(r.bucket)).catch(() => 1);
    if (n) bump(ctx.blocked, 'recording_objects_left', n);
  }
  const gone = await db.execute(sql`
    DELETE FROM browser_recordings r WHERE r.org_id = ${ctx.orgId} AND r.deleted_at IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM browser_recording_chunks c WHERE c.recording_id = r.id)
    RETURNING 1`);
  bump(ctx.erased, 'browser_recordings', gone.length);
  await deleteRows(db, ctx, 'browser_captcha_solves');
  const browsers = await db.execute(sql`
    DELETE FROM browsers b WHERE b.org_id = ${ctx.orgId}
       AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = b.sandbox_id)
       AND NOT EXISTS (SELECT 1 FROM browser_recordings r WHERE r.browser_id = b.id)
    RETURNING 1`);
  bump(ctx.erased, 'browsers', browsers.length);
}

// 5. Volumes: delete each live one through the volume service (it ends its
//    connected bucket and shared metadata), then, once the last has been
//    deleted for VOLUME_SETTLE_DAYS, every object under vol/<org>/ and the rows.
async function eraseVolumes(ctx: Ctx): Promise<void> {
  await guard(ctx);
  // The mounts of the org's deleted sandboxes, ended. The volume reaper does
  // this for a deleted sandbox (vol/gc.ts reapDeletedSandboxMounts), but only
  // while its row exists and never for an 'unflushed' mount, which pins its
  // volume like a live one; the writes it holds are the erased org's own.
  // Never while a sandbox of the org is live or a live host still runs a
  // command for the mount's sandbox.
  const [liveSbx] = await db.execute(sql`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ctx.orgId} AND deleted_at IS NULL`);
  if (!Number(liveSbx?.n)) {
    const ended = await db.execute(sql`
      UPDATE volume_mounts m SET state = 'unmounted', unmounted_at = now(), updated_at = now()
       WHERE m.org_id = ${ctx.orgId}
         AND m.volume_id IN (SELECT id FROM volumes WHERE org_id = ${ctx.orgId})
         AND m.unmounted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = m.sandbox_id AND s.deleted_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM host_commands c JOIN hosts h ON h.id = c.host_id
                          WHERE c.sandbox_id = m.sandbox_id AND c.status IN ('pending', 'in_progress')
                            AND h.last_heartbeat > now() - make_interval(days => ${HOST_GONE_DAYS}))
      RETURNING 1`);
    bump(ctx.erased, 'volume_mounts_ended', ended.length);
  }
  const live = await db.execute(sql`
    SELECT id FROM volumes WHERE org_id = ${ctx.orgId} AND driver = 'vold' AND deleted_at IS NULL LIMIT ${VOLUME_BATCH}`);
  if (live.length) {
    const { deleteVolume } = await import('./vol/service');
    const { volumes } = await import('./db/schema');
    const { eq } = await import('drizzle-orm');
    for (const v of live) {
      try {
        const [vol] = await (dbClient as any).db.select().from(volumes).where(eq(volumes.id, v.id)).limit(1);
        if (!vol) continue;
        const r: any = await deleteVolume(vol);
        if (r?.ok) bump(ctx.erased, 'volumes_deleted', 1);
        else bump(ctx.blocked, 'volume_busy', 1);
      } catch (e: any) {
        bump(ctx.blocked, 'volume_busy', 1);
        console.warn(`[org-erasure] ${ctx.orgId}: volume ${v.id} not deleted yet: ${e?.message ?? e}`);
      }
    }
    return;
  }
  const [s] = await db.execute(sql`
    SELECT count(*)::int AS n, max(deleted_at) AS last FROM volumes WHERE org_id = ${ctx.orgId} AND driver = 'vold'`);
  if (!Number(s?.n)) return;
  if (s.last && new Date(s.last).getTime() > Date.now() - VOLUME_SETTLE_DAYS * 86_400_000) {
    bump(ctx.blocked, 'volumes_settling', Number(s.n));
    return;
  }
  const own = ctx.store?.own ?? null;
  if (own) {
    const prefix = orgVolumePrefix(ctx.orgId, own.prefix);
    if (!prefix) { bump(ctx.blocked, 'volume_prefix_unsafe', 1); return; }
    if (!await deletePrefix(ctx, 'volume_objects', own.bucket, prefix)) return;   // more next pass
  }
  await guard(ctx);
  const ids = (await db.execute(sql`SELECT id FROM volumes WHERE org_id = ${ctx.orgId} AND driver = 'vold' AND deleted_at IS NOT NULL LIMIT ${VOLUME_BATCH}`))
    .map((r) => String(r.id));
  if (!ids.length) return;
  const arr = textArray(ids);
  await gdb().execute(sql`DELETE FROM volume_directory WHERE volume_id = ANY(${arr})`);
  for (const id of ids) {
    try {
      const control = ((dbClient as any).dbControl ?? dbClient.db) as any;
      const n = await control.transaction(async (tx: any) => {
        // What hangs off the volume without a cascade, then the volume (the rest cascades).
        await tx.execute(sql`DELETE FROM volume_recipe_writes WHERE commit_id IN (SELECT id FROM volume_commits WHERE volume_id = ${id})`);
        await tx.execute(sql`DELETE FROM volume_pending_commits WHERE volume_id = ${id}`);
        await tx.execute(sql`DELETE FROM volume_pending_blocks WHERE volume_id = ${id}`);
        await tx.execute(sql`DELETE FROM volume_mounts WHERE volume_id = ${id}`);
        return (await tx.execute(sql`DELETE FROM volumes WHERE id = ${id} AND org_id = ${ctx.orgId} AND deleted_at IS NOT NULL RETURNING 1`) as any[]).length;
      });
      bump(ctx.erased, 'volumes', n);
    } catch (e: any) {
      bump(ctx.blocked, 'volume_row_held', 1);
      console.warn(`[org-erasure] ${ctx.orgId}: volume row ${id} held: ${e?.message ?? e}`);
    }
  }
}

// 6. Templates, this region's share. The rows are global and the home region
//    deletes them (eraseGlobal), so each region first RECORDS the org's
//    template ids (org_erasures.templates) and works from that record: a
//    region that runs later still knows what to erase. Per template, once:
//    its host dir, unless another live template shares it (a derived child
//    shares its parent's, api/templates.ts evictRootfs); then, each pass until
//    a listing finds nothing left to delete, the files under its own
//    <prefix>/templates/<id>/ that no other template names (a template derived
//    from it, of any org, points at its parent's manifest), and its residency
//    rows. Nothing outside the template's own directory is ever deleted.
type TplRecord = Record<string, { dir: string | null; capture: string | null; done: boolean; evicted?: boolean }>;
const TEMPLATES_PER_PASS = 100;
async function eraseTemplateCopies(ctx: Ctx): Promise<void> {
  await guard(ctx);
  const [row] = await db.execute(sql`SELECT templates FROM org_erasures WHERE org_id = ${ctx.orgId}`);
  const rec: TplRecord = { ...((row?.templates ?? {}) as TplRecord) };
  const learn = (t: any) => {
    if (rec[t.id]) return;
    const dir = (t.rootfs_path as string | null)?.match(/\/templates\/([^/]+)\/[^/]+$/)?.[1] ?? null;
    rec[t.id] = { dir: dir && dir !== '_kernel' ? dir : null, capture: t.capture ?? null, done: false };
  };
  // The rows, read from the GLOBAL database (a replica may lag or be reloading).
  for (const t of await gdb().execute(sql`SELECT id, rootfs_path, capture FROM templates WHERE org_id = ${ctx.orgId}`) as any[]) learn(t);
  // And, in a region other than home, the home region's own record: it holds
  // every template the home region saw before it let the rows go, so a region
  // that comes to the org after that still knows them.
  if ((dbGlobalMod as any).GLOBAL_DB_IS_SEPARATE) {
    try {
      const [h] = await gdb().execute(sql`SELECT templates FROM org_erasures WHERE org_id = ${ctx.orgId}`) as any[];
      for (const [id, t] of Object.entries((h?.templates ?? {}) as TplRecord)) {
        if (!rec[id]) rec[id] = { dir: t.dir ?? null, capture: t.capture ?? null, done: false };
      }
    } catch (e: any) {
      // Without it this region could record a short list and call itself done: fail the step, retry next pass.
      throw new Error(`the home region's template record is out of reach: ${e?.message ?? e}`);
    }
  }
  // Recorded FIRST, before any delete: the home region lets the rows go only
  // once its record holds every one of them (eraseGlobal).
  if (Object.keys(rec).length) await db.execute(sql`UPDATE org_erasures SET templates = ${JSON.stringify(rec)}::jsonb WHERE org_id = ${ctx.orgId}`);
  const pending = Object.keys(rec).filter((id) => !rec[id].done).sort().slice(0, TEMPLATES_PER_PASS);
  if (!pending.length) return;
  const mine = textArray(Object.keys(rec));
  const { enqueueHostCommand } = await import('./hostCommandPolicy');
  const hosts = (await db.execute(sql`SELECT id FROM hosts WHERE state = 'ready'`)).map((h) => String(h.id));
  const own = ctx.store?.own ?? null;
  // One read of the global catalogue for the whole batch (it is the home
  // database, across the WAN from other regions): which of these host dirs
  // another org's live template shares (a derived child), and which keys under
  // these directories another org's template names. The erased org's own
  // templates count for neither: they all go.
  const dirs = [...new Set(pending.map((id) => rec[id].dir).filter((d): d is string => !!d))];
  const prefixes = own ? pending.map((id) => templateDirPrefix(id, own.prefix)).filter((p): p is string => !!p) : [];
  const shared = new Set<string>(dirs.length ? (await gdb().execute(sql`
    SELECT DISTINCT substring(rootfs_path from '/templates/([^/]+)/[^/]+$') AS dir FROM templates
     WHERE id <> ALL(${mine}) AND state IN ('ready', 'building')
       AND substring(rootfs_path from '/templates/([^/]+)/[^/]+$') = ANY(${textArray(dirs)})`) as any[]).map((r) => String(r.dir)) : []);
  const likes = textArray(prefixes.map((p) => p.replace(/[\\%_]/g, '\\$&') + '%'));
  const named = new Set<string>();
  if (prefixes.length) {
    for (const k of await gdb().execute(sql`
        SELECT manifest_s3_key AS k FROM templates WHERE id <> ALL(${mine}) AND manifest_s3_key LIKE ANY(${likes})`) as any[]) named.add(String(k.k));
    for (const k of await db.execute(sql`
        SELECT manifest_key AS k FROM template_regions WHERE template_id <> ALL(${mine}) AND manifest_key LIKE ANY(${likes})`)) named.add(String(k.k));
  }
  for (const id of pending) {
    const t = rec[id];
    if (!t.evicted) {
      const evictDir = t.dir && !shared.has(t.dir) ? t.dir : null;
      // Marked done only once a command could be sent (a region with no ready
      // host retries next pass; one that comes back later drops dirs whose
      // template row is gone, hostTemplateDirs.ts).
      if (hosts.length || (!evictDir && t.capture !== 'stateful')) {
        for (const hid of (evictDir ? hosts : [])) {
          await enqueueHostCommand({ hostId: hid, sandboxId: null, op: 'template.evict', payload: { name: evictDir } }).catch(() => {});
        }
        if (t.capture === 'stateful') {
          // With every burst capture of it the host reports (seedBaker.ts snapshotDropNames): its memory images go too.
          const { snapshotDropNames } = await import('./seedBaker');
          const snaps = new Map(((await db.execute(sql`SELECT id, COALESCE(metadata->'snapshotTemplates', '[]'::jsonb) AS snaps FROM hosts WHERE state = 'ready'`)) as any[])
            .map((h) => [String(h.id), h.snaps]));
          for (const hid of hosts) {
            for (const name of snapshotDropNames(`stateful-${id}`, snaps.get(hid))) {
              await enqueueHostCommand({ hostId: hid, sandboxId: null, op: 'template.drop_snapshot', payload: { name } }).catch(() => {});
            }
          }
        }
        t.evicted = true;
      }
    }
    let filesDone = true;
    if (own) {
      const p = templateDirPrefix(id, own.prefix);
      if (!p) { bump(ctx.blocked, 'template_prefix_unsafe', 1); continue; }
      filesDone = await deletePrefix(ctx, 'template_objects', own.bucket, p, (k) => named.has(k));
    }
    const tr = await db.execute(sql`DELETE FROM template_regions WHERE template_id = ${id} RETURNING 1`);
    bump(ctx.erased, 'template_regions', tr.length);
    if (filesDone && t.evicted) t.done = true; else bump(ctx.blocked, 'template_objects_left', 1);
  }
  await db.execute(sql`UPDATE org_erasures SET templates = ${JSON.stringify(rec)}::jsonb WHERE org_id = ${ctx.orgId}`);
  const left = Object.values(rec).filter((t) => !t.done).length;
  if (left) bump(ctx.blocked, 'template_copies_left', left);
}

/** Whether every sandbox of the org is ended (step 1 ends a batch a pass). An app's rows wait for it: they say which are its VMs. */
async function sandboxesEnded(ctx: Ctx): Promise<boolean> {
  const [live] = await db.execute(sql`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ctx.orgId} AND deleted_at IS NULL`);
  if (Number(live?.n)) ctx.blocked.apps_wait_for_sandboxes = Number(live.n);
  return !Number(live?.n);
}

/** The releases last: where the app is a copy, its delete takes nothing along, and they still say whose the other rows are. */
async function eraseAppRows(ctx: Ctx): Promise<void> {
  if (!await sandboxesEnded(ctx)) return;
  for (const t of APP_TABLES) {
    const r = await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE ctid IN (
      SELECT ctid FROM ${sql.raw(t)} WHERE app_id IN ${appsOf(ctx.orgId)} LIMIT ${ROW_BATCH}) RETURNING 1`);
    bump(ctx.erased, t, r.length);
    if (r.length >= ROW_BATCH) return;   // more next pass
  }
  await deleteRows(db, ctx, 'app_deployments');
}

// 7. The rest of this region's rows. Runner rows wait for the sandboxes: a
//    runner VM is a sandbox, and its row is how the controller finds it.
async function eraseRegionalRows(ctx: Ctx): Promise<void> {
  await guard(ctx);
  for (const t of ['sandbox_schedules', 'sandbox_idempotency_keys', 'sandbox_spawn_admissions', 'app_alert_events', 'app_alert_state', 'app_crons', 'app_cron_runs', 'app_log_target_state', 'git_connections', 'volume_cache_entries']) {
    await deleteRows(db, ctx, t);
  }
  await eraseAppRows(ctx);
  // Static sites once no release serves one: the objects, then the rows that say there are some.
  const [serving] = await db.execute(sql`SELECT count(*)::int AS n FROM app_deployments WHERE org_id = ${ctx.orgId}`);
  const own = ctx.store?.own;
  if (Number(serving?.n)) bump(ctx.blocked, 'static_sites_wait_for_deployments', 1);
  else {
    let gone = true;
    if (own) for (const p of await orgStaticSitePrefixes(ctx.orgId, own.prefix)) gone = await deletePrefix(ctx, 'static_site_objects', own.bucket, p) && gone;
    if (gone) await deleteRows(db, ctx, 'app_sites');
  }
  // Bindings name a secret (RESTRICT): they go before the home region deletes the secrets.
  await deleteRows(db, ctx, 'sandbox_secret_bindings');
  // Orphan backups the org left: the objects, then the record.
  const orphans = await db.execute(sql`
    SELECT s3_key, bucket FROM orphan_backups WHERE org_id = ${ctx.orgId} AND reaped_at IS NULL LIMIT ${OBJECT_BATCH}`);
  for (const o of orphans) {
    const b = (o.bucket as string | null) ?? ctx.store?.own?.bucket;
    if (b && !await deleteObjects(ctx, 'orphan_backup_objects', b, [String(o.s3_key)])) continue;
    await db.execute(sql`UPDATE orphan_backups SET reaped_at = now() WHERE s3_key = ${o.s3_key} AND reaped_at IS NULL`);
  }
  await db.execute(sql`DELETE FROM orphan_backups WHERE org_id = ${ctx.orgId} AND reaped_at IS NOT NULL`);
  const [live] = await db.execute(sql`SELECT count(*)::int AS n FROM sandboxes WHERE org_id = ${ctx.orgId}`);
  if (Number(live?.n)) { bump(ctx.blocked, 'runners_wait_for_sandboxes', 1); return; }
  for (const t of RUNNER_TABLES) await deleteRows(db, ctx, t);
  const [v] = await db.execute(sql`SELECT count(*)::int AS n FROM volumes WHERE org_id = ${ctx.orgId}`);
  if (!Number(v?.n)) {
    for (const t of ['volume_chunk_refs', 'volume_chunks', 'volume_commit_intents', 'volume_pending_blocks', 'volume_org_usage',
                     'local_volume_rate_events', 'shared_volume_rate_events', 'shared_volume_usage_reconciliation']) {
      await deleteRows(db, ctx, t);
    }
  }
}

// 8. Signing in: what is left of it, then, in the home region, the clients. That delete takes along what came in between.
async function eraseSignIns(ctx: Ctx): Promise<void> {
  await guard(ctx);
  for (const t of SIGN_IN_TABLES) {
    const r = await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE ctid IN (
      SELECT ctid FROM ${sql.raw(t)} WHERE ${signInsOf(ctx.orgId)} LIMIT ${ROW_BATCH}) RETURNING 1`);
    bump(ctx.erased, t, r.length);
    if (r.length >= ROW_BATCH) return;   // more next pass
  }
  if (ctx.home) await deleteRows(gdb(), ctx, 'bauth_oauth_client', 'reference_id');
}

// 9. The global rows (home region only).
async function eraseGlobal(ctx: Ctx): Promise<void> {
  await guard(ctx);
  const g = gdb();
  // API keys: deleted, and every cache that holds one told so, in the same transaction.
  const { recordAuthInvalidations } = await import('./authInvalidation');
  const { evict, authCacheKey } = await import('./authCache');
  const keys: any[] = await g.transaction(async (tx: any) => {
    const rows = await tx.execute(sql`
      DELETE FROM api_keys WHERE id IN (SELECT id FROM api_keys WHERE org_id = ${ctx.orgId} LIMIT ${ROW_BATCH})
      RETURNING id, prefix`) as any[];
    if (rows.length) await recordAuthInvalidations(tx, rows.map((r) => authCacheKey.apiKey(String(r.prefix))));
    return rows;
  });
  for (const k of keys) evict(authCacheKey.apiKey(String(k.prefix)));
  bump(ctx.erased, 'api_keys', keys.length);

  const deliveries = await g.execute(sql`
    DELETE FROM webhook_deliveries WHERE id IN (
      SELECT id FROM webhook_deliveries WHERE webhook_id IN (SELECT id FROM webhooks WHERE org_id = ${ctx.orgId}) LIMIT ${ROW_BATCH})
    RETURNING 1`) as any[];
  bump(ctx.erased, 'webhook_deliveries', deliveries.length);
  await deleteRows(g, ctx, 'webhook_create_receipts');
  if (deliveries.length < ROW_BATCH) await deleteRows(g, ctx, 'webhooks');
  for (const t of ['chatgpt_logins', 'agent_profiles', 'oidc_trusts', 'app_pull_requests', 'app_projects', 'app_log_targets', 'browser_credentials', 'browser_signing_keys', 'browser_extensions', 'browser_site_routes']) {
    await deleteRows(g, ctx, t);
  }
  try { await deleteRows(g, ctx, 'org_secrets'); }       // versions cascade
  catch (e: any) { bump(ctx.blocked, 'secrets_bound', 1); console.warn(`[org-erasure] ${ctx.orgId}: secrets still bound: ${e?.message ?? e}`); }
  // apps (their deployments, regional, went in eraseRegionalRows of this same pass). Here the delete takes app_vms along.
  if (await sandboxesEnded(ctx)) try { await deleteRows(g, ctx, 'apps'); } catch (e: any) { bump(ctx.blocked, 'apps_held', 1); console.warn(`[org-erasure] ${ctx.orgId}: apps held: ${e?.message ?? e}`); }

  // Browser profiles through their own delete: archive objects first, then the row.
  const profiles = await g.execute(sql`SELECT id FROM browser_profiles WHERE org_id = ${ctx.orgId} LIMIT ${SANDBOX_BATCH}`) as any[];
  if (profiles.length) {
    const { deleteProfile } = await import('./browsers/profiles');
    const owner = { orgId: ctx.orgId, apiKeyId: null, role: 'org', orgRole: 'owner' } as any;
    for (const p of profiles) {
      try { await deleteProfile(owner, String(p.id)); bump(ctx.erased, 'browser_profiles', 1); }
      catch (e: any) { bump(ctx.blocked, 'browser_profile_left', 1); console.warn(`[org-erasure] ${ctx.orgId}: profile ${p.id}: ${e?.message ?? e}`); }
    }
  }
  // A sealed profile's tombstone keeps its browsers sealed; once they are gone it guards nothing.
  const [b] = await db.execute(sql`SELECT count(*)::int AS n FROM browsers WHERE org_id = ${ctx.orgId}`);
  if (!Number(b?.n) && !profiles.length) await deleteRows(g, ctx, 'sealed_profile_tombstones');

  // Managed PI: the blob objects under agent-blobs/<org>/ first, then the rows
  // (events and blob index through their sessions; versions cascade with agents
  // but are counted on their own). The sessions' sandboxes and volumes are the
  // org's ordinary ones, erased with the rest of its sandboxes and volumes.
  const own = ctx.store?.own ?? null;
  if (own && safeIdForPrefix(ctx.orgId)) {
    const prefix = joinPrefix(own.prefix, `agent-blobs/${ctx.orgId}/`);
    if (!await deletePrefix(ctx, 'agent_blob_objects', own.bucket, prefix)) return;   // more next pass
  }
  for (const t of ['agent_session_events', 'agent_session_blobs']) {
    const r = await g.execute(sql`DELETE FROM ${sql.raw(t)} WHERE ctid IN (
      SELECT ctid FROM ${sql.raw(t)} WHERE session_id IN (SELECT id FROM agent_sessions WHERE org_id = ${ctx.orgId}) LIMIT ${ROW_BATCH})
      RETURNING 1`) as any[];
    bump(ctx.erased, t, r.length);
    if (r.length >= ROW_BATCH) return;   // more next pass
  }
  for (const t of ['agent_sessions', 'agent_versions', 'agents']) await deleteRows(g, ctx, t);

  await deleteRows(g, ctx, 'bauth_invitation', 'organization_id', 'invitations');
  // Sessions first: they are found through the members.
  const sess = await g.execute(sql`
    UPDATE bauth_session SET active_organization_id = NULL, updated_at = now()
     WHERE user_id IN (SELECT user_id FROM bauth_member WHERE organization_id = ${ctx.orgId})
       AND active_organization_id = ${ctx.orgId} RETURNING 1`) as any[];
  bump(ctx.erased, 'sessions_active_org', sess.length);
  await deleteRows(g, ctx, 'bauth_member', 'organization_id', 'members');
  const prof = await g.execute(sql`
    UPDATE bauth_organization
       SET logo = NULL,
           metadata = CASE WHEN jsonb_typeof(metadata) = 'object' THEN (
             SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each(metadata) e
              WHERE e.key = ANY(${`{${PLATFORM_METADATA_KEYS.join(',')}}`}::text[])) ELSE NULL END
     WHERE id = ${ctx.orgId} AND (logo IS NOT NULL OR ${tenantMetadataSql(sql`metadata`)})
    RETURNING 1`) as any[];
  bump(ctx.erased, 'org_profile', prof.length);

  // Templates, last. Deprecated and their build output scrubbed at once, so
  // nothing creates from them again (the seed baker included); this region
  // recorded their ids earlier in this pass (eraseTemplateCopies), so the
  // rows may go whenever no sandbox names them, here or by the hourly
  // deprecated-template purge. Another region that never recorded one finds
  // its copy as a residency row with no template (orphanTemplateCopySweep).
  const tpl = await g.execute(sql`
    UPDATE templates SET state = 'deprecated', build_logs = NULL,
           name = CASE WHEN state = 'deprecated' THEN name ELSE name || '__erased_' || substr(id, 5, 8) END
     WHERE org_id = ${ctx.orgId} AND (state <> 'deprecated' OR build_logs IS NOT NULL)
    RETURNING 1`) as any[];
  bump(ctx.erased, 'templates_deprecated', tpl.length);
  const ids = (await g.execute(sql`SELECT id FROM templates WHERE org_id = ${ctx.orgId}`) as any[]).map((x) => String(x.id));
  if (ids.length) {
    const [r] = await db.execute(sql`SELECT templates FROM org_erasures WHERE org_id = ${ctx.orgId}`);
    const rec = (r?.templates ?? {}) as TplRecord;
    // Only once this region's record holds every one of them, each done, and
    // the templates step did not fail this pass: a row gone is a file nobody
    // here can find again.
    const copiesLeft = ctx.blocked.step_failed_templates || ids.some((id) => !rec[id]?.done);
    if (copiesLeft) {
      bump(ctx.blocked, 'templates_wait_for_copies', 1);
    } else {
      try {
        const t = await g.execute(sql`
          DELETE FROM templates t WHERE t.org_id = ${ctx.orgId} AND t.state = 'deprecated'
             AND NOT EXISTS (SELECT 1 FROM sandboxes s WHERE s.template_id = t.id)
          RETURNING 1`) as any[];
        bump(ctx.erased, 'templates', t.length);
      } catch (e: any) {
        bump(ctx.blocked, 'templates_held', 1);
        console.warn(`[org-erasure] ${ctx.orgId}: templates held: ${e?.message ?? e}`);
      }
    }
  }
}

// ── one org, one pass ────────────────────────────────────────────────────────

export type OrgPassResult = {
  orgId: string;
  mode: 'dry_run' | 'on';
  archivedAt: string;
  outcome: 'planned' | 'erasing' | 'erased' | 'claimed_elsewhere' | 'restored' | 'failed';
  remaining: Record<string, number>;
  erased: Record<string, number>;
  blocked: Record<string, number>;
  overdue: boolean;
  error?: string;
};

const nonZero = (m: Record<string, number>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v));
const fmt = (m: Record<string, number>) => Object.entries(nonZero(m)).map(([k, v]) => `${k}=${v}`).join(' ') || '-';
const daysSince = (d: Date) => (Date.now() - d.getTime()) / 86_400_000;

async function eraseOrgOnce(orgId: string, archivedAt: Date, mode: 'dry_run' | 'on', home: boolean, self: string): Promise<OrgPassResult> {
  const base = { orgId, mode, archivedAt: archivedAt.toISOString(), remaining: {}, erased: {}, blocked: {}, overdue: daysSince(archivedAt) >= ERASURE_OVERDUE_DAYS };
  const claimed = await claim(orgId, archivedAt, mode, self);
  if (!claimed) return { ...base, outcome: 'claimed_elsewhere' };
  const store = erasureStore();
  try {
    if (!await stillArchived(orgId)) {
      await release(orgId, self, sql`mode = ${mode}`);
      return { ...base, outcome: 'restored' };
    }
    if (mode === 'dry_run') {
      const remaining = await orgErasureInventory(orgId, { home });
      const own = store?.own;
      const vp = own ? orgVolumePrefix(orgId, own.prefix) : null;
      if (store && own && vp) remaining.volume_objects = (await store.list(own.bucket, vp, 1000)).keys.length;
      if (store && own) for (const p of await orgStaticSitePrefixes(orgId, own.prefix)) {
        remaining.static_site_objects = (remaining.static_site_objects ?? 0) + (await store.list(own.bucket, p, 1000)).keys.length;
      }
      await release(orgId, self, sql`mode = 'dry_run', remaining = ${JSON.stringify(nonZero(remaining))}::jsonb, last_error = NULL`);
      const out: OrgPassResult = { ...base, outcome: claimed.state === 'erasing' ? 'erasing' : 'planned', remaining };
      console.log(`[org-erasure] DRY-RUN (deleted nothing) org=${orgId} archived=${base.archivedAt} `
        + `day=${daysSince(archivedAt).toFixed(1)} would erase {${fmt(remaining)}}`);
      return out;
    }

    // A paused create must be fenced out BEFORE inventory/deletion. Unlike
    // ordinary erasure steps, a failed closure aborts the entire pass.
    const { closeNativeCreatesForErasure } = await import('./fencedNativeCreate');
    await closeNativeCreatesForErasure(orgId, home);
    const firstPass = claimed.state !== 'erasing';
    const startedAt = claimed.startedAt ?? new Date();
    if (firstPass) {
      await db.execute(sql`UPDATE org_erasures SET state = 'erasing', mode = 'on', started_at = COALESCE(started_at, now())
                            WHERE org_id = ${orgId} AND claimed_by = ${self}`);
      await auditRaw({ orgId, action: 'org.erasure_started', resourceType: 'org', resourceId: orgId,
        actorType: 'system', status: 'ok',
        metadata: { region: PT_REGION || 'single', archived_at: base.archivedAt, day: Math.floor(daysSince(archivedAt)) } }, { sync: true });
    }
    const ctx: Ctx = { orgId, home, startedAt, self, store, budget: OBJECT_BATCH, erased: {}, objects: {}, blocked: {}, kept: {} };
    // Each step on its own: one that fails (a reference nobody named, an
    // object store error) is recorded and retried next pass, and does not keep
    // the others from running. A restore or a lost claim stops the pass.
    const steps: Array<[string, (c: Ctx) => Promise<void>]> = [
      ['sandboxes', softDeleteSandboxes], ['durable_snapshots', deleteDurableSnapshots], ['sandbox_rows', purgeSandboxRows],
      ['browsers', eraseBrowsers], ['volumes', eraseVolumes], ['templates', eraseTemplateCopies], ['regional_rows', eraseRegionalRows],
      ['sign_ins', eraseSignIns],
      ...(home ? [['global_rows', eraseGlobal] as [string, (c: Ctx) => Promise<void>]] : []),
    ];
    const failures: string[] = [];
    for (const [name, step] of steps) {
      try { await step(ctx); }
      catch (e: any) {
        if (e instanceof Restored || e instanceof ClaimLost) throw e;
        bump(ctx.blocked, `step_failed_${name}`, 1);
        failures.push(`${name}: ${String(e?.message ?? e).slice(0, 200)}`);
        console.warn(`[org-erasure] ${orgId}: step ${name} failed: ${e?.message ?? e}`);
      }
    }

    const remaining = await orgErasureInventory(orgId, { home });
    // Objects deleted this pass mean the store was not yet empty: done only
    // after a pass that found nothing left to delete.
    for (const [k, v] of Object.entries(ctx.objects)) remaining[k] = v;
    const left = Object.values(remaining).some((v) => v > 0) || Object.keys(nonZero(ctx.blocked)).length > 0;
    const total = { ...claimed.erased };
    for (const [k, v] of Object.entries(ctx.erased)) total[k] = (total[k] ?? 0) + v;
    if (!left) {
      await release(orgId, self, sql`state = 'erased', erased_at = now(), remaining = '{}'::jsonb,
                               erased = ${JSON.stringify(total)}::jsonb, last_error = NULL`);
      await auditRaw({ orgId, action: 'org.erasure_completed', resourceType: 'org', resourceId: orgId,
        actorType: 'system', status: 'ok',
        metadata: { region: PT_REGION || 'single', home, archived_at: base.archivedAt, started_at: startedAt.toISOString(),
                    days_after_archive: Math.floor(daysSince(archivedAt)), erased: total } }, { sync: true });
      console.log(`[org-erasure] ERASED org=${orgId} day=${daysSince(archivedAt).toFixed(1)} {${fmt(total)}}`);
      return { ...base, outcome: 'erased', remaining: {}, erased: ctx.erased, blocked: ctx.blocked };
    }
    const shown = { ...nonZero(remaining), ...Object.fromEntries(Object.entries(nonZero(ctx.blocked)).map(([k, v]) => [`blocked_${k}`, v])) };
    await release(orgId, self, sql`remaining = ${JSON.stringify(shown)}::jsonb, erased = ${JSON.stringify(total)}::jsonb,
                                   last_error = ${failures.length ? failures.join('; ').slice(0, 1000) : null}`);
    const line = `org=${orgId} day=${daysSince(archivedAt).toFixed(1)} erased {${fmt(ctx.erased)}} left {${fmt(remaining)}} blocked {${fmt(ctx.blocked)}}`;
    if (base.overdue) console.warn(`[org-erasure] OVERDUE (past day ${ERASURE_OVERDUE_DAYS} of ${ERASURE_DEADLINE_DAYS}): ${line}`);
    else console.log(`[org-erasure] ${line}`);
    return { ...base, outcome: 'erasing', remaining, erased: ctx.erased, blocked: ctx.blocked };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 500);
    if (e instanceof ClaimLost) return { ...base, outcome: 'claimed_elsewhere', error: msg };
    await release(orgId, self, sql`last_error = ${msg}`).catch(() => {});
    if (e instanceof Restored) return { ...base, outcome: 'restored', error: msg };
    console.warn(`[org-erasure] ${base.overdue ? `OVERDUE (past day ${ERASURE_OVERDUE_DAYS} of ${ERASURE_DEADLINE_DAYS}) ` : ''}${orgId}: pass failed: ${msg}`);
    return { ...base, outcome: 'failed', error: msg };
  }
}

/** One pass: up to storage.org_erasure_orgs_per_pass eligible orgs, each its bounded share. */
export async function orgErasurePass(opts: { mode?: ErasureMode; limit?: number; home?: boolean; claimer?: string; isLeader?: () => boolean } = {}): Promise<OrgPassResult[]> {
  const mode = opts.mode ?? orgErasureMode();
  if (mode === 'off') return [];
  const home = opts.home ?? isHomeRegion();
  const out: OrgPassResult[] = [];
  for (const o of await pickEligible(opts.limit ?? orgsPerPass())) {
    if (opts.isLeader && !opts.isLeader()) break;   // leadership lost mid-pass: the new leader carries on
    out.push(await eraseOrgOnce(o.orgId, o.archivedAt, mode, home, opts.claimer ?? SELF));
  }
  return out;
}

/** The plan for one org as an operator sees it (GET /internal/admin/org-erasure/:orgId). Read-only. */
export async function orgErasurePlan(orgId: string): Promise<Record<string, unknown>> {
  const [t] = await db.execute(sql`SELECT deleted_at FROM org_tombstones WHERE org_id = ${orgId}`);
  const [row] = await db.execute(sql`
    SELECT state, mode, archived_at, started_at, erased_at, last_pass_at, passes, remaining, erased, last_error
      FROM org_erasures WHERE org_id = ${orgId}`);
  const archivedAt = t?.deleted_at ? new Date(t.deleted_at) : null;
  const day = (n: number) => archivedAt ? new Date(archivedAt.getTime() + n * 86_400_000).toISOString() : null;
  const reason = NEVER_ERASED.includes(orgId) ? 'platform_org'
    : !archivedAt ? 'not_archived'
    : daysSince(archivedAt) < ERASURE_GRACE_DAYS ? 'in_return_window'
    : row?.state === 'erased' && new Date(row.erased_at) >= archivedAt ? 'already_erased'
    : null;
  return {
    org_id: orgId, mode: orgErasureMode(), region: PT_REGION || null, home: isHomeRegion(),
    archived_at: archivedAt?.toISOString() ?? null, grace_ends_at: day(ERASURE_GRACE_DAYS), deadline_at: day(ERASURE_DEADLINE_DAYS),
    eligible: reason === null, reason,
    record: row ?? null,
    inventory: await orgErasureInventory(orgId),
  };
}

// ── leaks that outlive any org (item 3 of the DPA work) ──────────────────────
//
// Three stores kept data past 90 days whatever the org's state. While the
// switch is on, each gets an expiry no shorter than the 30 days the purge
// already gives a deleted sandbox's objects:
//   - CAS chunks-trash/: emptied by the CAS sweep (casGC.ts trashPurgeOn),
//     7 days after a chunk lands there, as flags.cas_trash_purge_enabled does.
//   - Objects of sandboxes hard-deleted with objects left behind (a failed-start
//     row dropped at its retention bound kept its tarball, manifests and
//     backup on purpose; and the 30-day purge never removed a snapshot's older
//     generations): rowlessSandboxSweep, 30 days after the hard delete, from
//     the deletion ledger (sandbox_deletions, hard_deleted).
//   - Orphan backups (backups/ objects no row owns): the orphan-backup scan and
//     reap (orphanBackups.ts), daily, 30 days after an orphan is first seen.

const LEAK_HOLD_DAYS = 30;
const LEDGER_BATCH = 5000;
const STATE_KEY = 'org_erasure.leaks';
type LeakState = {
  ledgerCursor?: number; dryCursor?: number; dryPlan?: { sandboxes: number; objects: number };
  /** Rows whose objects sit in a bucket this region holds no credentials for: counted, never reached. */
  foreignSkipped?: number;
  /** A row whose delete keeps failing: where, how many passes, and how many such rows were given up. */
  stuckAt?: number; stuckPasses?: number; stuckSkipped?: number;
  rowlessAt?: string; orphanSweepAt?: string;
};
/** Passes a ledger row may keep failing (one a hour) before the sweep moves past it and counts it. */
const STUCK_PASSES = 24;

async function leakState(): Promise<LeakState> {
  const [r] = await db.execute(sql`SELECT value FROM region_state WHERE key = ${STATE_KEY}`);
  return (r?.value ?? {}) as LeakState;
}
async function saveLeakState(patch: LeakState): Promise<void> {
  const next = { ...(await leakState()), ...patch };
  await db.execute(sql`
    INSERT INTO region_state (key, value, updated_by, updated_at)
    VALUES (${STATE_KEY}, ${JSON.stringify(next)}::jsonb, 'org-erasure', now())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`);
}

/** Every sandbox this database hard-deleted at least LEAK_HOLD_DAYS ago, in
 *  ledger order from a saved cursor: its archive tarball, its snapshot
 *  manifests and every generation under vms/<id>/, unless a sandboxes row has
 *  that id again (adopted, restored) or a host command of the last
 *  HOST_GONE_DAYS names its vms/<id>/ (a fork reading it). The backup is left
 *  to the orphan-backup sweep, which re-checks ownership by key and can still
 *  adopt it.
 *
 *  It starts at the first row of the ledger, so its first passes reach years
 *  of history: it runs hourly, reads up to LEDGER_BATCH hard deletes a pass,
 *  and stops once storage.org_erasure_leak_objects_per_hour objects that
 *  EXIST are deleted (a key already gone costs nothing), and dry_run walks the
 *  same rows on a cursor of its own, LISTING what it would delete and adding
 *  it to a running plan in region_state ('org_erasure.leaks'.dryPlan) and the
 *  log, deleting nothing: read the plan, then switch on.
 *
 *  A row it cannot finish never holds up the rest for long: objects in a bucket
 *  this region holds no credentials for are skipped and counted in
 *  region_state (no other region's ledger has the row, so an operator with
 *  that bucket's credentials must take them); a failed delete stops the pass
 *  at that row, logged, and after STUCK_PASSES failed passes the row is given
 *  up, logged and counted; a spent budget resumes at that row next hour. */
export async function rowlessSandboxSweep(mode: ErasureMode, opts: { limit?: number; maxObjects?: number } = {}): Promise<{ rows: number; objects: number; cursor: number; foreign: number }> {
  const st = await leakState();
  const dry = mode !== 'on';
  const from = Number((dry ? st.dryCursor : st.ledgerCursor) ?? 0);
  if (mode === 'off') return { rows: 0, objects: 0, cursor: from, foreign: 0 };
  const store = erasureStore();
  if (!store?.own) return { rows: 0, objects: 0, cursor: from, foreign: 0 };
  let cap = opts.maxObjects ?? 2000;
  if (opts.maxObjects === undefined) { try { cap = Math.max(1, config.cfgNumber(config.K.ORG_ERASURE_LEAK_OBJECTS_PER_HOUR)); } catch { /* the registry default */ } }
  const rows = await db.execute(sql`
    SELECT d.id, d.sandbox_id, d.recorded_at < now() - make_interval(days => ${LEAK_HOLD_DAYS}) AS due,
           d.archive_s3_key, d.archive_s3_bucket, d.snap_refs_bucket, d.snap_refs_rootfs_key, d.snap_refs_mem_key,
           d.snap_refs_sidecar_key, d.snap_refs_descriptor_key,
           EXISTS (SELECT 1 FROM sandboxes s WHERE s.id = d.sandbox_id) AS has_row
      FROM sandbox_deletions d
     WHERE d.id > ${from} AND d.hard_deleted
     ORDER BY d.id
     LIMIT ${opts.limit ?? LEDGER_BATCH}`);
  const inflight = new Set((await db.execute(sql`
    SELECT DISTINCT m[1] AS sbx FROM host_commands hc,
           LATERAL regexp_matches(hc.payload::text, 'vms/(sbx_[A-Za-z0-9_]+)/', 'g') AS m
     WHERE hc.finished_at IS NULL
       AND hc.created_at > now() - make_interval(days => ${HOST_GONE_DAYS})`)).map((r) => String(r.sbx)));
  const ctx: Ctx = { orgId: '-', home: false, startedAt: new Date(), self: '-', store, budget: cap,
    erased: {}, objects: {}, blocked: {}, kept: {} };
  let cursor = from, n = 0, foreign = 0, planned = 0;
  let stop: string | null = null;
  const patch: LeakState = {};
  for (const r of rows) {
    if (!r.due) break;                       // ids follow time: everything after is younger
    if (!r.has_row && safeIdForPrefix(r.sandbox_id)) {
      if (inflight.has(r.sandbox_id)) { stop = `a host command of the last ${HOST_GONE_DAYS} days reads vms/${r.sandbox_id}/`; break; }
      const snapKeys = [r.snap_refs_rootfs_key, r.snap_refs_mem_key, r.snap_refs_sidecar_key, r.snap_refs_descriptor_key];
      const snapBucket = (r.snap_refs_bucket as string | null) ?? store.own.bucket;
      const archBucket = (r.archive_s3_bucket as string | null) ?? store.own.bucket;
      if (!store.canDelete(snapBucket) || (r.archive_s3_key && !store.canDelete(archBucket))) {
        // No region's sweep will reach these (the ledger is regional): counted
        // in region_state for an operator holding that bucket's credentials.
        foreign++;
      } else {
        // Only objects that exist count: the snapshot keys live under the
        // vms/<id>/ listing, and the tarball is listed by its own key first.
        const found: Array<[string, string[]]> = [];
        if (r.archive_s3_key) {
          const a = await store.list(archBucket, String(r.archive_s3_key), 1);
          if (a.keys.includes(String(r.archive_s3_key))) found.push([archBucket, [String(r.archive_s3_key)]]);
        }
        let more = false;
        for (const p of sandboxVmsPrefixes(String(r.sandbox_id), snapKeys, store.own.prefix)) {
          const l = await store.list(snapBucket, p, Math.max(1, ctx.budget));
          found.push([snapBucket, l.keys.filter((k) => k.startsWith(p))]);
          more ||= l.more;
        }
        const count = found.reduce((a, [, ks]) => a + ks.length, 0);
        if (dry) { planned += count; n++; }
        else {
          if (count && ctx.budget < count && n > 0) { stop = 'the pass\'s object budget is spent'; break; }
          let ok = true;
          for (const [b, ks] of found) ok = (await deleteObjects(ctx, 'rowless_objects', b, ks)) && ok;
          if (more) { stop = 'the pass\'s object budget is spent'; break; }
          if (!ok) {
            const passes = st.stuckAt === Number(r.id) ? Number(st.stuckPasses ?? 0) + 1 : 1;
            if (passes < STUCK_PASSES) {
              Object.assign(patch, { stuckAt: Number(r.id), stuckPasses: passes });
              stop = `a delete under vms/${r.sandbox_id}/ failed (pass ${passes} of ${STUCK_PASSES} before it is skipped)`;
              break;
            }
            Object.assign(patch, { stuckAt: undefined, stuckPasses: 0, stuckSkipped: Number(st.stuckSkipped ?? 0) + 1 });
            console.warn(`[org-erasure] rowless sandbox sweep: gave up on ledger row ${r.id} (${r.sandbox_id}) after ${STUCK_PASSES} failed passes`);
          }
          n++;
        }
      }
    }
    cursor = Number(r.id);
    if (!dry && ctx.budget <= 0) { stop = 'the pass\'s object budget is spent'; break; }
  }
  if (foreign) patch.foreignSkipped = Number(st.foreignSkipped ?? 0) + foreign;
  if (dry) {
    const plan = st.dryPlan ?? { sandboxes: 0, objects: 0 };
    if (cursor !== from) Object.assign(patch, { dryCursor: cursor, dryPlan: { sandboxes: plan.sandboxes + n, objects: plan.objects + planned } });
  } else if (cursor !== from) {
    patch.ledgerCursor = cursor;
  }
  if (Object.keys(patch).length) await saveLeakState(patch);
  const objects = dry ? planned : (ctx.objects.rowless_objects ?? 0);
  if (objects || foreign || stop) {
    console.log(`[org-erasure] rowless sandbox sweep${dry ? ' DRY-RUN (deleted nothing)' : ''}: ${objects} object(s) `
      + `${dry ? 'would be deleted' : 'deleted'} of ${n} sandbox(es) hard-deleted ${LEAK_HOLD_DAYS}+ days ago, ${foreign} in a bucket `
      + `this region holds no credentials for (left, counted in region_state ${STATE_KEY}), ledger cursor ${cursor}${stop ? `; stopped: ${stop}` : ''}`);
  }
  return { rows: n, objects, cursor, foreign };
}

/** The orphan-backup scan and reap (orphanBackups.ts), at most once a day per
 *  region (the time is kept in region_state, so a deploy does not rerun it).
 *  Only while on: the scan reads every sandbox id. */
export async function orphanBackupSweep(mode: ErasureMode): Promise<{ scanned: number; reaped: number } | null> {
  if (mode !== 'on' || !s3Cfg()) return null;
  const st = await leakState();
  if (st.orphanSweepAt && Date.now() - new Date(st.orphanSweepAt).getTime() < ORPHAN_SWEEP_EVERY_MS) return null;
  await saveLeakState({ orphanSweepAt: new Date().toISOString() });
  const { scanOrphanBackups, reapOrphanBackups } = await import('./orphanBackups');
  const scan = await scanOrphanBackups();
  const reap = await reapOrphanBackups({ dryRun: false, limit: 1000 });
  await auditRaw({ orgId: null, action: 'system.orphan_backups_swept', resourceType: 'orphan_backup', resourceId: null,
    actorType: 'system', status: 'ok', metadata: { scanned: scan.scanned, orphans: scan.orphans, ...reap } });
  return { scanned: scan.scanned, reaped: reap.deleted };
}

/** This region's copies of templates whose row is gone from the catalogue: a
 *  residency row (template_regions, regional) whose template no longer exists.
 *  Its files under <prefix>/templates/<id>/ (keys another template names are
 *  kept), then the row. The home database cascades these rows with the
 *  template, so this finds work only in the other regions: an erased org's
 *  templates that a region did not record, and any template deleted since.
 *  Absence is first seen in this region's replica and then CONFIRMED in the
 *  global database: a replica being reloaded shows every template missing.
 *  Kept while any sandbox row in this region still names the template. dry_run
 *  counts. */
export async function orphanTemplateCopySweep(mode: ErasureMode, limit = 100): Promise<{ orphans: number; done: number }> {
  if (mode === 'off') return { orphans: 0, done: 0 };
  const seen = (await db.execute(sql`
    SELECT DISTINCT tr.template_id FROM template_regions tr
     WHERE NOT EXISTS (SELECT 1 FROM templates t WHERE t.id = tr.template_id)
     LIMIT ${limit}`)).map((r) => String(r.template_id));
  if (!seen.length) return { orphans: 0, done: 0 };
  const live = new Set((await gdb().execute(sql`SELECT id FROM templates WHERE id = ANY(${textArray(seen)})`) as any[]).map((r) => String(r.id)));
  const used = new Set((await db.execute(sql`
    SELECT DISTINCT template_id FROM sandboxes WHERE template_id = ANY(${textArray(seen)})`)).map((r) => String(r.template_id)));
  const orphans = seen.filter((id) => !live.has(id) && !used.has(id));
  if (mode !== 'on' || !orphans.length) return { orphans: orphans.length, done: 0 };
  const store = erasureStore();
  const ctx: Ctx = { orgId: '-', home: false, startedAt: new Date(), self: '-', store, budget: OBJECT_BATCH,
    erased: {}, objects: {}, blocked: {}, kept: {} };
  let done = 0;
  const own = store?.own ?? null;
  const prefixes = own ? orphans.map((id) => templateDirPrefix(id, own.prefix)).filter((p): p is string => !!p) : [];
  const likes = textArray(prefixes.map((p) => p.replace(/[\\%_]/g, '\\$&') + '%'));
  const named = new Set<string>();
  if (prefixes.length) {
    for (const k of await gdb().execute(sql`SELECT manifest_s3_key AS k FROM templates WHERE manifest_s3_key LIKE ANY(${likes})`) as any[]) named.add(String(k.k));
    for (const k of await db.execute(sql`
        SELECT manifest_key AS k FROM template_regions WHERE template_id <> ALL(${textArray(orphans)}) AND manifest_key LIKE ANY(${likes})`)) named.add(String(k.k));
  }
  for (const id of orphans) {
    let ok = true;
    if (own) {
      const p = templateDirPrefix(id, own.prefix);
      if (!p) continue;
      ok = await deletePrefix(ctx, 'template_objects', own.bucket, p, (k) => named.has(k));
    }
    if (!ok) continue;
    await db.execute(sql`DELETE FROM template_regions tr WHERE tr.template_id = ${id}
                          AND NOT EXISTS (SELECT 1 FROM templates t WHERE t.id = tr.template_id)`);
    done++;
  }
  if (done) console.log(`[org-erasure] deleted this region's copies of ${done} template(s) whose row is gone (${ctx.objects.template_objects ?? 0} object(s))`);
  return { orphans: orphans.length, done };
}

/** What signing in left in this region for a client that is gone: of an erased org, or deleted by its owner. The home
 *  region's delete of a client takes only the home region's own along, so this finds work only in the others. Absence is
 *  confirmed in the global database, as for templates: while this region's copy is reloaded, every client is missing, and
 *  everybody would have to sign in again. dry_run counts. */
export async function orphanSignInSweep(mode: ErasureMode, limit = 100): Promise<{ clients: number; done: number }> {
  if (mode === 'off') return { clients: 0, done: 0 };
  const seen = (await db.execute(sql`
    SELECT DISTINCT s.client_id FROM (${sql.join(SIGN_IN_TABLES.map((t) => sql`SELECT client_id FROM ${sql.raw(t)}`), sql` UNION ALL `)}) s
     WHERE NOT EXISTS (SELECT 1 FROM bauth_oauth_client c WHERE c.client_id = s.client_id)
     LIMIT ${limit}`)).map((r) => String(r.client_id));
  if (!seen.length) return { clients: 0, done: 0 };
  const live = new Set((await gdb().execute(sql`SELECT client_id FROM bauth_oauth_client WHERE client_id = ANY(${textArray(seen)})`) as any[]).map((r) => String(r.client_id)));
  const gone = seen.filter((id) => !live.has(id));
  if (mode !== 'on' || !gone.length) return { clients: gone.length, done: 0 };
  let done = 0;
  for (const t of SIGN_IN_TABLES) {
    done += (await db.execute(sql`DELETE FROM ${sql.raw(t)} WHERE ctid IN (
      SELECT ctid FROM ${sql.raw(t)} WHERE client_id = ANY(${textArray(gone)}) LIMIT ${ROW_BATCH}) RETURNING 1`)).length;
  }
  console.log(`[org-erasure] deleted ${done} consent(s) and token(s) for ${gone.length} sign-in client(s) that are gone`);
  return { clients: gone.length, done };
}

// ── the loop ─────────────────────────────────────────────────────────────────

let loopStarted = false;
let running = false;
// The ledger sweep's cap (storage.org_erasure_leak_objects_per_hour) is an hourly one.
const ROWLESS_EVERY_MS = 60 * 60_000;

/** Region leader, every LOOP_EVERY_MS, its own leadership check per pass. OFF
 *  costs one config read a pass. Never throws. */
export function startOrgErasureLoop(isLeader: () => boolean): void {
  if (loopStarted) return;
  loopStarted = true;
  const tick = async () => {
    if (running || !isLeader()) return;
    const mode = orgErasureMode();
    if (mode === 'off') return;
    running = true;
    try {
      const results = await orgErasurePass({ mode, isLeader });
      if (results.length) {
        const by = results.reduce((m: Record<string, number>, r) => (m[r.outcome] = (m[r.outcome] ?? 0) + 1, m), {});
        console.log(`[org-erasure] pass (${mode}): ${results.length} org(s) ${fmt(by)}`);
      }
      // The leaks, each on its own so one failing does not stop the others.
      if (isLeader()) {
        // Hourly per region, the time kept in region_state so a deploy does not spend the budget again.
        const at = (await leakState().catch(() => ({} as LeakState))).rowlessAt;
        if (!at || Date.now() - new Date(at).getTime() >= ROWLESS_EVERY_MS) {
          await saveLeakState({ rowlessAt: new Date().toISOString() }).catch(() => {});
          await rowlessSandboxSweep(mode).catch((e: any) => console.warn(`[org-erasure] rowless sandbox sweep failed: ${e?.message ?? e}`));
        }
      }
      if (isLeader()) await orphanTemplateCopySweep(mode).catch((e: any) => console.warn(`[org-erasure] orphan template sweep failed: ${e?.message ?? e}`));
      if (isLeader()) await orphanSignInSweep(mode).catch((e: any) => console.warn(`[org-erasure] orphan sign-in sweep failed: ${e?.message ?? e}`));
      if (isLeader()) await orphanBackupSweep(mode).catch((e: any) => console.warn(`[org-erasure] orphan-backup sweep failed: ${e?.message ?? e}`));
    } catch (e: any) {
      console.warn(`[org-erasure] pass failed: ${e?.message ?? e}`);
    } finally {
      running = false;
    }
  };
  // First pass a few minutes after election: a blue/green swap settles first.
  setTimeout(() => { void tick(); setInterval(() => { void tick(); }, LOOP_EVERY_MS).unref?.(); }, 5 * 60_000).unref?.();
}
