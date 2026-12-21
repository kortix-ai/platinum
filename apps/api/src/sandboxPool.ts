// The sandbox warm pool (limits.org_overrides[org].sandboxWarmPool = N, 1..8; off unless granted).
//
// A plain create of a granted org (poolRefusal: a template or an image, its size and region, a name,
// metadata and the lifecycle timers; nothing that changes what boots or what reaches the guest) takes a
// ready sandbox its region's leader made ahead for the same bucket (org, template, size, region) and
// answers at once, `via: "pool"`. Any other create, or one finding none ready, takes the regular path.
//
// A pooled sandbox is an ordinary sandbox of its org, made by the one create path (fill: POST / in
// process with the service mark `sandbox_pool`), so it restores from its template's capture, or boots
// cold, exactly as the create it stands in for would. Until a create claims it, it is platform inventory:
// metadata.pool = 'true', which lists, the org's admission (sandbox_spawn_check_pool), the usage sampler
// and the created webhook already read so, and metadata.pool_key = its bucket. A claim (claimPooledSandbox)
// is one transaction: the oldest ready sandbox of the bucket (SKIP LOCKED) becomes the caller's (its name,
// metadata, timers, creator; the pool marks off), its billing watermark moves to the claim, and, under the
// org's admission lock, the org's resource pool must still have room with it in, as a create's admission
// requires; else nothing is claimed. A claimed sandbox never goes back.
//
// Buckets are learned, not configured: each plain create of a granted org notes its bucket here
// (noteDemand, region_state DEMAND_KEY, per region). The leader keeps every bucket noted within
// DEMAND_MS at the org's size, at most MAX_BUCKETS per org (the latest), and retires a pooled sandbox
// whose bucket is no longer wanted, whose org is no longer granted, or that has waited POOL_TTL_MS (a
// fresh one replaces it, so none ages on a host).
//
// Per region: each region's leader keeps its own region's pools (the fill names this control plane's
// region), and only that region's creates claim from them; a sandbox row is its region's.

import { inArray, sql } from 'drizzle-orm';
import { db } from './db/client';
import { regionState, templates } from './db/schema';
import { cfgJson, K, orgDefaultPool, orgPoolLimits, sandboxPoolBatchClaimEnabled, sandboxPoolWindowsError } from './config';
import { fulfilled, KeyedBatcher, logBatchFailure, provenRolledBack, rejected } from './gateBatch';
import type { RegionRoom } from './browsers/poolCapacity';
import { PT_REGION } from './cpRegion';
import { poolTiers } from './hostPools';
import { landingRegionFor, normalizeToPublicRegion } from './regions';
import { refuseWhen, refusalDetail, pipelinedTransaction } from './db/pipeline';
import type { AuthCtx } from './auth';

/** The most ready sandboxes one org may be given per bucket. */
export const SANDBOX_POOL_SIZE_MAX = 8;
/** A pooled sandbox older than this is retired and replaced. */
export const POOL_TTL_MS = 30 * 60_000;
/** A bucket is kept this long after the last plain create that noted it (a weekly run finds it ready). */
export const DEMAND_MS = 8 * 24 * 60 * 60_000;
/** The most buckets one org's pool keeps (its latest noted). */
export const MAX_BUCKETS = 4;
/** The region_state row: { "<org>": { "<bucket key>": ms of its last plain create } }. */
export const DEMAND_KEY = 'sandboxes.warm_pool.demand';

const TEMPLATE_ID = /^tpl_[0-9A-Za-z_]{1,64}$/;
const REGION = /^[a-z0-9-]{1,32}$/;

/** What a pooled sandbox is: its org's template at a size, in a region (null: the control plane's own). */
export type Bucket = { templateId: string; cpu: number; ramMb: number; diskGb: number; region: string | null };

export const bucketKey = (b: Bucket): string => `sp:${b.templateId}:${b.cpu}:${b.ramMb}:${b.diskGb}:${b.region ?? '-'}`;

export function parseBucketKey(key: string): Bucket | null {
  const m = /^sp:(tpl_[0-9A-Za-z_]{1,64}):(\d{1,4}):(\d{1,8}):(\d{1,6}):([a-z0-9-]{1,32})$/.exec(key);
  if (!m) return null;
  const [, templateId, cpu, ram, disk, region] = m;
  return { templateId: templateId!, cpu: Number(cpu), ramMb: Number(ram), diskGb: Number(disk), region: region === '-' ? null : region! };
}

export function validBucket(b: Bucket): boolean {
  return TEMPLATE_ID.test(b.templateId) && [b.cpu, b.ramMb, b.diskGb].every((n) => Number.isSafeInteger(n) && n > 0)
    && (b.region === null || REGION.test(b.region));
}

/** The org's pool size per bucket (limits.org_overrides[org].sandboxWarmPool), 0 when not granted or on a read error. */
export function sandboxWarmPoolSize(orgId: string): number {
  try {
    const v = (cfgJson<Record<string, { sandboxWarmPool?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxWarmPool;
    return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? Math.min(v, SANDBOX_POOL_SIZE_MAX) : 0;
  } catch { return 0; }
}

/**
 * A daily window in which one org's pool holds more: an org that creates in a burst at a fixed time (100 at once,
 * every day at 09:00 UTC) has that many ready when it comes. limits.org_overrides[org].sandboxWarmPoolWindows =
 * [{ "utc": "08:45", "minutes": 45, "size": 100, "template": "tpl_..." }]: from 08:45 UTC for 45 minutes, the org's
 * latest noted bucket of that template (the burst's size and region) is kept at `size`, kept wanted however many
 * other buckets the org noted since, filled once per window (fills counted in region_state, so a new leader does not
 * fill it again after the burst; a failed fill gives its count back), never retired for its age, and brought back
 * to the org's own size when the window ends. Only that bucket: a window never sizes the org's other buckets.
 */
export type PoolWindow = { utc: string; minutes: number; size: number; template: string };
export const WINDOW_SIZE_MAX = 128, WINDOW_MINUTES_MAX = 180;
/** After a window ends, an org with no size of its own still tries a claim this long (its burst may run late). */
export const WINDOW_GRACE_MS = 10 * 60_000;

/** Why a windows value is refused, or null (config.ts sandboxPoolWindowsError: the admin PATCH refuses it). */
export const windowsError = sandboxPoolWindowsError;

/** The org's windows, each one this build can read (one it cannot, from a newer build, is left out alone). */
export function poolWindows(orgId: string): PoolWindow[] {
  try {
    const v = (cfgJson<Record<string, { sandboxWarmPoolWindows?: unknown }>>(K.ORG_OVERRIDES) || {})?.[orgId]?.sandboxWarmPoolWindows;
    return Array.isArray(v) ? v.filter((w) => windowsError([w]) === null) as PoolWindow[] : [];
  } catch { return []; }
}

/** The window of `w` that `now` falls in, by its start (ms), or null: today's, or yesterday's when it runs past midnight. */
export function windowStart(w: PoolWindow, now: number, slackMs = 0): number | null {
  const [h, m] = w.utc.split(':').map(Number);
  const day = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());
  for (const start of [day + (h! * 60 + m!) * 60_000, day - 86_400_000 + (h! * 60 + m!) * 60_000]) {
    if (now >= start && now < start + w.minutes * 60_000 + slackMs) return start;
  }
  return null;
}

/**
 * Each open window's bucket: the org's latest bucket of the window's template among its noted ones (`noted`:
 * bucket key -> ms of its last plain create), by bucket key. Two windows on one bucket: the larger.
 */
export function windowBuckets(noted: Record<string, number>, windows: PoolWindow[], now: number): Map<string, { w: PoolWindow; start: number; bucket: Bucket }> {
  const out = new Map<string, { w: PoolWindow; start: number; bucket: Bucket }>();
  for (const w of windows) {
    const start = windowStart(w, now);
    if (start === null) continue;
    let latest: { key: string; at: number; bucket: Bucket } | null = null;
    for (const [key, at] of Object.entries(noted)) {
      const b = parseBucketKey(key);
      if (!b || b.templateId !== w.template || typeof at !== 'number' || now - at > DEMAND_MS) continue;
      if (!latest || at > latest.at) latest = { key, at, bucket: b };
    }
    if (!latest) continue;
    const cur = out.get(latest.key);
    if (!cur || w.size > cur.w.size) out.set(latest.key, { w, start, bucket: latest.bucket });
  }
  return out;
}

/** Whether a plain create of this bucket may find a pooled sandbox: the org has a size of its own, or a window of
 *  the bucket's template is open now or ended within WINDOW_GRACE_MS. The route asks it before a claim, so an org
 *  with windows only does not take its admission lock for nothing all day. */
export function claimMayFind(orgId: string, b: Bucket, now: number): boolean {
  if (sandboxWarmPoolSize(orgId) > 0) return true;
  return poolWindows(orgId).some((w) => w.template === b.templateId && windowStart(w, now, WINDOW_GRACE_MS) !== null);
}

// READY COUNTS: how many pooled sandboxes of each org's bucket the keeper's last pass found ready, less the claims
// this process made since. A claim takes the org's admission lock and runs its room check, whether or not a sandbox
// is there to take (claimPooledSandbox), so a burst against a pool of 4 made every create wait its turn on that lock
// for nothing once the 4 were gone: prod 2026-12-09, 100 creates at once of a bench org with a pool of 4, the
// claim attempt (in [create-timing] p_mounts) p50 709 ms, p90 755 ms, and each waiting claim held one of the request
// pool's connections. With a count in hand, only as many claims as there are ready sandboxes go out at once; the
// rest take the regular path at once. A fill that comes up adds itself (fillDone), so the count lags only claims
// made by another process. No count, or one older than READY_FRESH_MS (not the leader, a stalled keeper): at most
// as many claims at once as the bucket can hold (claimCap: the org's size, or an open window's), never more.
const READY_FRESH_MS = 10_000;
const ready = new Map<string, number>();
let readyAt = 0;
const claimsInFlight = new Map<string, number>();
const readyKey = (orgId: string, key: string) => `${orgId} ${key}`;

/** The keeper's pass: the ready pooled sandboxes it keeps, by org and bucket. */
export function publishReady(kept: Array<{ orgId: string; key: string; state: string; retiring?: boolean }>, now = Date.now()): void {
  ready.clear();
  for (const p of kept) {
    // The claim's own rule (claimPooledSandbox: running, not being retired). The keeper's kept list has already
    // left out what it retires now, a sandbox filled under another pool among them.
    if (p.state !== 'running' || p.retiring) continue;
    const k = readyKey(p.orgId, p.key);
    ready.set(k, (ready.get(k) ?? 0) + 1);
  }
  readyAt = now;
}

/**
 * May this create try to claim from its bucket now? Null: every ready sandbox of the bucket is already being claimed
 * (or none is ready), so the regular path. Otherwise call done() once, with whether the claim took one.
 */
export function claimSlot(orgId: string, b: Bucket, now = Date.now()): { done(claimed: boolean): void } | null {
  const k = readyKey(orgId, bucketKey(b));
  const known = readyAt > 0 && now - readyAt < READY_FRESH_MS ? (ready.get(k) ?? 0) : claimCap(orgId, b, now);
  const flying = claimsInFlight.get(k) ?? 0;
  if (flying >= known) return null;
  claimsInFlight.set(k, flying + 1);
  let settled = false;
  return {
    done(claimed: boolean) {
      if (settled) return;
      settled = true;
      const left = (claimsInFlight.get(k) ?? 1) - 1;
      if (left > 0) claimsInFlight.set(k, left); else claimsInFlight.delete(k);
      if (claimed && ready.has(k)) ready.set(k, Math.max(0, ready.get(k)! - 1));
    },
  };
}

/** The most pooled sandboxes this bucket can hold now: the org's own size, or an open window's for its template. */
export function claimCap(orgId: string, b: Bucket, now = Date.now()): number {
  let cap = sandboxWarmPoolSize(orgId);
  for (const w of poolWindows(orgId)) {
    if (w.template === b.templateId && windowStart(w, now, WINDOW_GRACE_MS) !== null) cap = Math.max(cap, w.size);
  }
  return cap;
}

/** A fill of this bucket came up (the keeper's create answered running): one more ready to claim. */
export function fillDone(orgId: string, b: Bucket): void {
  if (!readyAt) return;
  const k = readyKey(orgId, bucketKey(b));
  ready.set(k, (ready.get(k) ?? 0) + 1);
}

/** Whether the org has a pool: its own size above 0, or a window. Its plain creates note their buckets; its keeper keeps it. */
export function sandboxWarmPoolGranted(orgId: string): boolean {
  return sandboxWarmPoolSize(orgId) > 0 || poolWindows(orgId).length > 0;
}

/** The orgs granted a pool. */
export function sandboxWarmPoolOrgs(): string[] {
  try {
    const map = cfgJson<Record<string, unknown>>(K.ORG_OVERRIDES) || {};
    return Object.keys(map).filter((org) => sandboxWarmPoolGranted(org));
  } catch { return []; }
}

/**
 * The create body keys a pooled sandbox can serve. Each one is either part of its bucket (the template or
 * image, the size, the region) or written by the claim on the row (name, metadata, the lifecycle timers and
 * the run-time limit), or does not change the sandbox (wait, the warm-pool switch). Any other key changes
 * what boots, what reaches the guest or where it runs (env, secrets, volumes, network, exposure, ssh keys,
 * a runner, a host pool, a parent, a cost cap, ...): such a create is not poolable.
 */
const POOLABLE_KEYS = new Set([
  'template', 'templateId', 'template_id', 'image', 'cpu', 'ram_mb', 'ramMb', 'disk_gb', 'diskGb', 'region',
  'name', 'metadata', 'auto_stop_minutes', 'auto_archive_days', 'auto_delete_days', 'auto_resume', 'ttl_seconds',
  'wait', 'skipWarmPool', 'gpus', 'envVars', 'env', 'ssh_keys', 'volume_ids',
]);

/**
 * Why this create may not take a pooled sandbox (null: it may). `raw`: the request's JSON as sent;
 * `ctx`: what the handler resolved. A key with its default value (gpus 0, empty env, no ssh keys, no
 * volume ids) is plain.
 */
export function poolRefusal(raw: Record<string, unknown>, ctx: { idempotencyKey: boolean; service: boolean; query: boolean }): string | null {
  if (ctx.service) return 'a service create';
  if (ctx.idempotencyKey) return 'an Idempotency-Key';
  if (ctx.query) return 'a query parameter other than the wait';
  if (raw.skipWarmPool === true) return 'skipWarmPool';
  for (const k of Object.keys(raw)) if (!POOLABLE_KEYS.has(k)) return `the ${k} field`;
  if (raw.gpus !== undefined && raw.gpus !== 0) return 'gpus';
  for (const k of ['envVars', 'env'] as const) {
    const v = raw[k];
    if (v !== undefined && !(v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)) return k;
  }
  for (const k of ['ssh_keys', 'volume_ids'] as const) {
    const v = raw[k];
    if (v !== undefined && !(Array.isArray(v) && v.length === 0)) return k;
  }
  const image = raw.image;
  if (image !== undefined) {
    // { base_image } alone: the inline template its image resolves to is the bucket's.
    if (!image || typeof image !== 'object' || Array.isArray(image)) return 'image';
    for (const k of Object.keys(image)) if (k !== 'base_image') return `image.${k}`;
  }
  return null;
}

// ── demand ──────────────────────────────────────────────────────────────────

/** This process's notes not yet in region_state: org -> bucket key -> ms. */
const pendingDemand = new Map<string, Map<string, number>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
const DEMAND_FLUSH_MS = 2_000;

/** A plain create of a granted org noted its bucket: written within DEMAND_FLUSH_MS, on any control plane. */
export function noteDemand(orgId: string, b: Bucket, now = Date.now()): void {
  if (!validBucket(b)) return;
  requeue({ [orgId]: { [bucketKey(b)]: now } });
  flushTimer ??= setTimeout(() => {
    flushTimer = null;
    void flushDemand().catch((e) => console.warn(`[sandbox-pool] noting demand: ${(e as Error).message}`));
  }, DEMAND_FLUSH_MS);
  (flushTimer as { unref?: () => void }).unref?.();
}

function requeue(notes: DemandRow): void {
  for (const [org, buckets] of Object.entries(notes)) {
    let m = pendingDemand.get(org);
    if (!m) pendingDemand.set(org, (m = new Map()));
    for (const [k, at] of Object.entries(buckets)) m.set(k, Math.max(at, m.get(k) ?? 0));
  }
}

type DemandRow = Record<string, Record<string, number>>;

/** Merges this process's notes into region_state, keeping each bucket's later time and dropping old ones.
 *  A failed write keeps the notes for the next one. */
export async function flushDemand(now = Date.now()): Promise<void> {
  if (!pendingDemand.size) return;
  const mine: DemandRow = {};
  for (const [org, m] of pendingDemand) mine[org] = Object.fromEntries(m);
  pendingDemand.clear();
  // One statement: the row's value and these notes, merged per org and bucket in SQL (the later wins), so
  // two control planes noting at once both land.
  try {
    await db.execute(sql`
    INSERT INTO ${regionState} (key, value, updated_by) VALUES (${DEMAND_KEY}, ${JSON.stringify(mine)}::jsonb, 'sandbox-pool')
    ON CONFLICT (key) DO UPDATE SET value = (
      SELECT COALESCE(jsonb_object_agg(o.org, o.buckets), '{}'::jsonb) FROM (
        SELECT org, jsonb_object_agg(bucket, at) AS buckets FROM (
          SELECT org, bucket, max(at) AS at FROM (
            SELECT e.key AS org, b.key AS bucket, (b.value)::bigint AS at
              FROM jsonb_each(${regionState}.value) e, jsonb_each(e.value) b
             WHERE jsonb_typeof(e.value) = 'object' AND jsonb_typeof(b.value) = 'number'
            UNION ALL
            SELECT e.key, b.key, (b.value)::bigint FROM jsonb_each(EXCLUDED.value) e, jsonb_each(e.value) b
          ) u WHERE at > ${now - DEMAND_MS} GROUP BY org, bucket
        ) g GROUP BY org
      ) o), updated_by = 'sandbox-pool', updated_at = now()`);
  } catch (e) {
    requeue(mine);
    throw e;
  }
}

/** The buckets each granted org wants now: its latest MAX_BUCKETS noted within DEMAND_MS. */
export function wantedBuckets(demand: DemandRow, granted: string[], now: number): Map<string, Bucket[]> {
  const out = new Map<string, Bucket[]>();
  for (const org of granted) {
    const noted = Object.entries(demand[org] ?? {})
      .filter(([, at]) => typeof at === 'number' && now - at <= DEMAND_MS)
      .sort((a, b) => b[1] - a[1]).slice(0, MAX_BUCKETS)
      .map(([k]) => parseBucketKey(k)).filter((b): b is Bucket => !!b && validBucket(b));
    if (noted.length) out.set(org, noted);
  }
  return out;
}

async function readDemand(): Promise<DemandRow> {
  const rows = await db.execute(sql`SELECT value FROM ${regionState} WHERE key = ${DEMAND_KEY} LIMIT 1`) as Array<{ value: unknown }>;
  const v = rows[0]?.value;
  return v && typeof v === 'object' && !Array.isArray(v) ? v as DemandRow : {};
}

// ── the claim ───────────────────────────────────────────────────────────────

/** What the claim writes on the sandbox, as the create's INSERT would (api/sandboxes.ts). */
export type ClaimFields = {
  name: string | null;
  metadata: Record<string, unknown>;
  createdBy: string | null;
  autoStopMinutes: number | null;
  autoArchiveDays: number | null;
  autoDeleteDays: number | null;
  autoResume: boolean;
  expiresAt: Date | null;
  /** The org's resource caps now (orgPool.ts effectiveOrgPool). */
  caps: { maxTotalCpu: number; maxTotalRamMb: number; maxTotalDiskGb: number };
  /** Also return the claimed sandbox's host address and region (Claimed.route), for the exec route prime. */
  withRoute?: boolean;
};

export type Claimed = {
  id: string; hostId: string | null; region: string | null; placedPool: string | null; pool: string | null; poolFallback: string | null;
  /** ClaimFields.withRoute: the claimed sandbox's host address and region at the claim's commit, in the shape the exec
   *  path's own address read returns (invmAgent.ts ReadinessProxyRow), plus host_region (crossRegionProxy.ts). */
  route?: ClaimedRoute | null;
};
/** The host of a claimed sandbox, as the exec path's reads would see it at the claim's commit. */
export type ClaimedRoute = {
  public_ip: string; internal_ip: string | null; region: string | null; proxy_via: string | null; host_alive: boolean; host_region: string | null;
};

/**
 * Takes the oldest ready pooled sandbox of the org's bucket `key` for a create, in one round trip (BEGIN,
 * the claim, the room check under the org's admission lock and COMMIT sent together, db/pipeline.ts): it becomes the caller's sandbox (the claim's fields on it, the pool marks off), its
 * billing watermark moves to now (the sampler never billed it while pooled), and the org must still have
 * room with it counted, as a create's admission requires. Any refusal (none ready, no room, the gate, a
 * name another sandbox of the org holds) fails its statement, so nothing is claimed: null, and the create
 * takes the regular path, which answers with its own refusal. SKIP LOCKED: two creates never take the same
 * sandbox and neither waits.
 */
export async function claimPooledSandbox(orgId: string, key: string, f: ClaimFields): Promise<Claimed | null> {
  // flags.sandbox_pool_batch_claim: an unnamed claim goes through the org's bucket batcher, so a burst's claims
  // share transactions instead of queueing one by one on the admission lock (claimBatch). A named claim takes
  // the lock first (see claimOne), so it never batches.
  if (!f.name && sandboxPoolBatchClaimEnabled(orgId)) return claimBatcher.submit(`${orgId} ${key}`, { orgId, key, f });
  return claimOne(orgId, key, f);
}

/** One claim in its own transaction (claimPooledSandbox, as it was before batching). */
async function claimOne(orgId: string, key: string, f: ClaimFields): Promise<Claimed | null> {
  const now = new Date().toISOString();
  const lock = sql`SELECT pg_advisory_xact_lock(hashtext(${'sbx-admit:' + orgId}))`;
  // The caller's metadata over the fill's own (its reserved keys stay), the pool marks off. A name another
  // live sandbox of the org holds fails the claim (the partial unique index): the regular path answers 409.
  const claim = sql`
    WITH pick AS (
      SELECT s.id FROM sandboxes s
       WHERE s.org_id = ${orgId} AND s.metadata->>'pool' = 'true' AND s.metadata->>'pool_key' = ${key}
         AND s.deleted_at IS NULL AND s.state = 'running' AND NOT (s.metadata ? 'pool_retiring')
         -- Filled under the org's placement as it is now (its default pool, orgDefaultPool, or none): a sandbox
         -- pooled before that changed is the keeper's to retire, never a claim's (a lost grant must not hand out
         -- a dedicated host's sandbox, nor a new default a general one).
         AND s.pool IS NOT DISTINCT FROM ${orgDefaultPool(orgId)}
       ORDER BY s.created_at, s.id LIMIT 1 FOR UPDATE SKIP LOCKED
    ), s AS (
      UPDATE sandboxes x SET
             metadata = ((x.metadata - 'pool') - 'pool_key') || ${JSON.stringify(f.metadata)}::jsonb,
             name = ${f.name}, created_by = ${f.createdBy}::text, created_at = ${now}::timestamptz,
             auto_stop_minutes = COALESCE(${f.autoStopMinutes}::int, 0),
             auto_archive_days = COALESCE(${f.autoArchiveDays}::int, 0),
             auto_delete_days = COALESCE(${f.autoDeleteDays}::int, 0),
             auto_resume = ${f.autoResume}::boolean,
             expires_at = ${f.expiresAt ? f.expiresAt.toISOString() : null}::timestamptz,
             last_activity_at = ${now}::timestamptz
        FROM pick WHERE x.id = pick.id AND x.org_id = ${orgId} AND x.metadata->>'pool' = 'true' AND NOT (x.metadata ? 'pool_retiring')
      RETURNING x.id, x.host_id, x.region, x.placed_pool, x.pool, x.pool_fallback
    ), w AS (
      UPDATE sandbox_billing_watermark SET billed_through = ${now}::timestamptz,
             storage_billed_through = ${now}::timestamptz, updated_at = now()
        FROM s WHERE sandbox_billing_watermark.sandbox_id = s.id
      RETURNING 1
    )
    SELECT s.id, s.host_id, s.region, s.placed_pool, s.pool, s.pool_fallback, (SELECT count(*) FROM w)::int AS billed${f.withRoute
      // The columns vsockProxyURLFor and readHostRegion read, from the same commit (a hosts primary-key read; never metadata).
      ? sql`, (SELECT json_build_object('public_ip', h.public_ip, 'internal_ip', h.internal_ip, 'region', h.region,
               'proxy_via', h.proxy_via, 'host_alive', h.last_heartbeat > now() - interval '60 seconds',
               'host_region', COALESCE(h.region, s.region)) FROM hosts h WHERE h.id = s.host_id) AS route`
      : sql``} FROM s`;
  // None ready: the claim answers no row and changes nothing, so its COMMIT commits nothing (null below). No
  // refusal checks it: a refuseWhen whose detail is a constant is folded when the statement is planned and
  // fails whatever its condition (the room check's detail names a column, so it is evaluated per row).
  // The claimed sandbox counts against the org's pool now (it lost the mark): with it, and with every create
  // admitted and in flight, the pool must be within its caps; else the transaction rolls back.
  const room = sql`SELECT ${refuseWhen(sql`r.admitted IS NOT TRUE`, sql`'no_room ' || coalesce(r.admitted::text, 'none')`)} AS refused
    FROM (SELECT (SELECT admitted FROM sandbox_spawn_check_pool(${orgId}, 2147483647, 0, 0, 0,
      ${f.caps.maxTotalCpu}::bigint, ${f.caps.maxTotalRamMb}::bigint, ${f.caps.maxTotalDiskGb}::bigint) LIMIT 1) AS admitted) r`;
  // THE ORG'S ADMISSION LOCK IS TAKEN BY THE ROOM CHECK, AFTER THE CLAIM, for an unnamed claim: held for the
  // check and the COMMIT, never across the claim's own writes (a sandboxes row and its billing watermark). It
  // was taken first, so every admission of the org (sandbox_spawn_admit*) waited out each claim's writes. Prod
  // 2026-12-10, 30 creates at once of a bench org with 4 pooled: the 4 claims took 347-503 ms and no admission of
  // the burst settled before ~450 ms ([create-timing] admit~ 450-851), against 22 ms alone. Without the lock
  // first, two claims still never take the same sandbox (FOR UPDATE SKIP LOCKED), and the room check still
  // counts, under the lock, every admission and claim committed before it plus this claim's own (its count
  // takes its snapshot once the lock is held).
  //
  // A NAMED claim still takes the lock first. Its name goes into sandboxes_org_name_uniq with its UPDATE, and a
  // terminal create of the same name holds the lock (sandbox_spawn_terminal_check) while its INSERT waits on that
  // entry: lock after the claim would close a cycle there (Postgres breaks it after deadlock_timeout, 1 s, and
  // logs it). An unnamed claim writes NULL, which the name index leaves out. The one other entry a claim
  // rewrites under a unique index is its own (host_id, vsock_cid): a terminal create drawing that exact cid on
  // that host (~1 in 10^6) waits on it, fails 40P01 after ~1 s and retries with a fresh cid, as it would anyway.
  const checks: SQL[] = f.name ? [lock] : [];
  try {
    return await pipelinedTransaction(db, async (tx) => {
      const answers = await tx.send([...checks, claim, room], { commit: true });
      const [row] = answers[checks.length] as Array<{ id: string; host_id: string | null; region: string | null; placed_pool: string | null; pool: string | null; pool_fallback: string | null; billed: number; route?: ClaimedRoute | null }>;
      return row?.id ? {
        id: row.id, hostId: row.host_id, region: row.region, placedPool: row.placed_pool, pool: row.pool ?? null, poolFallback: row.pool_fallback ?? null,
        ...(f.withRoute ? { route: row.route ?? null } : {}),
      } : null;
    });
  } catch (e) {
    // A refusal (none ready, no room, the gate) or a name already taken: nothing claimed.
    if (refusalDetail(e) !== null || (e as { code?: string })?.code === '23505') return null;
    throw e;
  }
}
type SQL = ReturnType<typeof sql>;

/** The most claims one batch transaction carries. */
export const CLAIM_BATCH_MAX = 32;
type ClaimReq = { orgId: string; key: string; f: ClaimFields };

/**
 * flags.sandbox_pool_batch_claim. A claim's room check takes the org's admission lock and holds it through its
 * COMMIT, so the claims of a burst ran one after another at the database's commit latency: prod us-east
 * 2026-12-20, 100 creates at once all served from a ready window, pool_claim= p50 707 / p90 895 ms against
 * ~165 ms alone. Claims of one org and bucket fly at most 2 at a time (gateBatch.ts KeyedBatcher); one that
 * arrives while 2 are in flight waits for one, then goes out with every claim queued meanwhile, at most
 * CLAIM_BATCH_MAX, as ONE transaction (claimBatch). A batch of one is claimOne.
 */
const claimBatcher = new KeyedBatcher<ClaimReq, Claimed | null>(async (_k, items) => {
  if (items.length === 1) return Promise.allSettled([claimOne(items[0]!.orgId, items[0]!.key, items[0]!.f)]);
  const { orgId, key } = items[0]!;
  try {
    return fulfilled(await claimBatch(orgId, key, items.map((i) => i.f)));
  } catch (e) {
    claimBatcher.noteFailure();
    // The room check refused the batch, or it never got a connection: nothing committed, so each claim runs
    // alone and answers for itself (a refusal there is its own null). Anything else may have followed a COMMIT
    // that ran: each claim then fails as a lone claim whose answer was lost (the create's claimFailed path).
    if (refusalDetail(e) !== null || provenRolledBack(e)) {
      logBatchFailure('pool-claim', items.length, e, true);
      return Promise.allSettled(items.map((i) => claimOne(i.orgId, i.key, i.f)));
    }
    logBatchFailure('pool-claim', items.length, e, false);
    return rejected(items.length, e);
  }
}, CLAIM_BATCH_MAX);

/** Batches sent, claims they carried, the largest, failures and stalls (for /metrics and tests). */
export const claimBatchCounters = () => claimBatcher.counters();

/**
 * Claims up to fs.length of the bucket's oldest ready pooled sandboxes in ONE transaction: claim i (in fs
 * order) takes the i-th oldest and gets its own create's fields; one room check, under the org's admission
 * lock, counts every one of them; one COMMIT. Fewer ready than asked: the later claims answer null (they take
 * the regular path). Unnamed claims only (the name stays NULL, outside the org's name index). Throws on a
 * refusal (no room for all of them) or any database error; claimBatcher decides what each claim then answers.
 */
async function claimBatch(orgId: string, key: string, fs: ClaimFields[]): Promise<Array<Claimed | null>> {
  const now = new Date().toISOString();
  const reqs = fs.map((f, i) => ({
    rn: i + 1, metadata: f.metadata ?? {}, created_by: f.createdBy, auto_stop: f.autoStopMinutes,
    auto_archive: f.autoArchiveDays, auto_delete: f.autoDeleteDays, auto_resume: f.autoResume,
    expires_at: f.expiresAt ? f.expiresAt.toISOString() : null,
  }));
  // The tightest caps any of them read (each create read its own a moment apart).
  const caps = {
    maxTotalCpu: Math.min(...fs.map((f) => f.caps.maxTotalCpu)),
    maxTotalRamMb: Math.min(...fs.map((f) => f.caps.maxTotalRamMb)),
    maxTotalDiskGb: Math.min(...fs.map((f) => f.caps.maxTotalDiskGb)),
  };
  const claim = sql`
    WITH pick0 AS (
      SELECT s.id, s.created_at FROM sandboxes s
       WHERE s.org_id = ${orgId} AND s.metadata->>'pool' = 'true' AND s.metadata->>'pool_key' = ${key}
         AND s.deleted_at IS NULL AND s.state = 'running' AND NOT (s.metadata ? 'pool_retiring')
         AND s.pool IS NOT DISTINCT FROM ${orgDefaultPool(orgId)}
       ORDER BY s.created_at, s.id LIMIT ${fs.length} FOR UPDATE SKIP LOCKED
    ), pick AS (
      SELECT id, (row_number() OVER (ORDER BY created_at, id))::int AS rn FROM pick0
    ), req AS (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(reqs)}::jsonb) AS r(rn int, metadata jsonb, created_by text,
        auto_stop int, auto_archive int, auto_delete int, auto_resume boolean, expires_at timestamptz)
    ), s AS (
      UPDATE sandboxes x SET
             metadata = ((x.metadata - 'pool') - 'pool_key') || req.metadata,
             name = NULL, created_by = req.created_by, created_at = ${now}::timestamptz,
             auto_stop_minutes = COALESCE(req.auto_stop, 0),
             auto_archive_days = COALESCE(req.auto_archive, 0),
             auto_delete_days = COALESCE(req.auto_delete, 0),
             auto_resume = req.auto_resume,
             expires_at = req.expires_at,
             last_activity_at = ${now}::timestamptz
        FROM pick JOIN req ON req.rn = pick.rn
       WHERE x.id = pick.id AND x.org_id = ${orgId} AND x.metadata->>'pool' = 'true' AND NOT (x.metadata ? 'pool_retiring')
      RETURNING req.rn, x.id, x.host_id, x.region, x.placed_pool, x.pool, x.pool_fallback
    ), w AS (
      UPDATE sandbox_billing_watermark SET billed_through = ${now}::timestamptz,
             storage_billed_through = ${now}::timestamptz, updated_at = now()
        FROM s WHERE sandbox_billing_watermark.sandbox_id = s.id
      RETURNING 1
    )
    SELECT s.rn, s.id, s.host_id, s.region, s.placed_pool, s.pool, s.pool_fallback${fs.some((f) => f.withRoute)
      // As claimOne's route: only when a claim of the batch asked for it.
      ? sql`, (SELECT json_build_object('public_ip', h.public_ip, 'internal_ip', h.internal_ip, 'region', h.region,
               'proxy_via', h.proxy_via, 'host_alive', h.last_heartbeat > now() - interval '60 seconds',
               'host_region', COALESCE(h.region, s.region)) FROM hosts h WHERE h.id = s.host_id) AS route`
      : sql``}
      FROM s ORDER BY s.rn`;
  // As claimOne's: the lock is taken here, after the claims' writes, and held for the check and the COMMIT.
  const room = sql`SELECT ${refuseWhen(sql`r.admitted IS NOT TRUE`, sql`'no_room ' || coalesce(r.admitted::text, 'none')`)} AS refused
    FROM (SELECT (SELECT admitted FROM sandbox_spawn_check_pool(${orgId}, 2147483647, 0, 0, 0,
      ${caps.maxTotalCpu}::bigint, ${caps.maxTotalRamMb}::bigint, ${caps.maxTotalDiskGb}::bigint) LIMIT 1) AS admitted) r`;
  const rows = await pipelinedTransaction(db, async (tx) => {
    const answers = await tx.send([claim, room], { commit: true });
    return answers[0] as Array<{ rn: number; id: string; host_id: string | null; region: string | null; placed_pool: string | null; pool: string | null; pool_fallback: string | null; route: ClaimedRoute | null }>;
  });
  const byRn = new Map(rows.map((r) => [Number(r.rn), r]));
  return fs.map((f, i) => {
    const row = byRn.get(i + 1);
    return row?.id ? {
      id: row.id, hostId: row.host_id, region: row.region, placedPool: row.placed_pool, pool: row.pool ?? null, poolFallback: row.pool_fallback ?? null,
      ...(f.withRoute ? { route: row.route ?? null } : {}),
    } : null;
  });
}

// ── the keeper ──────────────────────────────────────────────────────────────

/** A pooled sandbox as the keeper sees it. `cpu`: its size; `placed`: on a host, so in its allocation. */
export type PooledSandbox = { id: string; orgId: string; key: string; state: string; createdAt: Date; cpu?: number; placed?: boolean; pool?: string | null;
  /** Marked by a retire in flight (retirePooled): no claim takes it. */
  retiring?: boolean };

/** The pooled sandboxes of these orgs only (the granted ones, and those that noted demand lately, whose
 *  leftovers a lost grant leaves): read through the org's live-row index, never a scan of every sandbox. */
export async function pooledSandboxes(orgIds: string[]): Promise<PooledSandbox[]> {
  if (!orgIds.length) return [];
  const rows = await db.execute(sql`
    SELECT id, org_id, metadata->>'pool_key' AS key, state, created_at, cpu, host_id IS NOT NULL AS placed, pool, metadata ? 'pool_retiring' AS retiring FROM sandboxes
     WHERE org_id IN (${sql.join(orgIds.map((o) => sql`${o}`), sql`, `)}) AND deleted_at IS NULL
       AND metadata->>'pool' = 'true' AND metadata ? 'pool_key'`) as Array<{ id: string; org_id: string; key: string; state: string; created_at: Date | string; cpu: number; placed: boolean; pool: string | null; retiring: boolean }>;
  return rows.map((r) => ({ id: r.id, orgId: r.org_id, key: r.key, state: r.state, createdAt: new Date(r.created_at), cpu: Number(r.cpu), placed: !!r.placed, pool: r.pool ?? null, retiring: !!r.retiring }));
}

/** Why the keeper deletes a pooled sandbox now, or null to keep it. `poolOf`: the org's placement pool now
 *  (orgDefaultPool, null = the general fleet); a sandbox filled under another one is no claim's any more. */
export function retireReason(p: PooledSandbox, wanted: Map<string, Bucket[]>, now: number, held = false,
  poolOf?: (orgId: string) => string | null): string | null {
  if (p.state === 'failed-start' || p.state === 'stopped' || p.state === 'archived' || p.state === 'deleted') return `its sandbox is ${p.state}`;
  const buckets = wanted.get(p.orgId);
  if (!buckets) return 'its org has no pool now';
  if (!buckets.some((b) => bucketKey(b) === p.key)) return 'no create wants its bucket now';
  if (poolOf && p.pool !== undefined && (p.pool ?? null) !== poolOf(p.orgId)) return `its org's placement pool is now ${poolOf(p.orgId) ?? 'general'}, not ${p.pool ?? 'general'}`;
  // In a window that holds its bucket (`held`) it waits for the burst, however long the window runs.
  if (now - p.createdAt.getTime() > POOL_TTL_MS && !held) return `it waited ${Math.round(POOL_TTL_MS / 60_000)} min`;
  // One stuck before running this long is not coming up.
  if (p.state !== 'running' && now - p.createdAt.getTime() > 5 * 60_000) return `its sandbox is still ${p.state}`;
  return null;
}

/** How many fills each (org, bucket) needs: its size less the pooled ones not being retired (ready or coming up). */
export function fillsNeeded(wanted: Map<string, Bucket[]>, kept: PooledSandbox[], sizeOf: (orgId: string, b: Bucket) => number): Array<{ orgId: string; bucket: Bucket; n: number }> {
  const have = new Map<string, number>();
  for (const p of kept) have.set(`${p.orgId} ${p.key}`, (have.get(`${p.orgId} ${p.key}`) ?? 0) + 1);
  const out: Array<{ orgId: string; bucket: Bucket; n: number }> = [];
  for (const [orgId, buckets] of wanted) {
    for (const b of buckets) {
      const n = sizeOf(orgId, b) - (have.get(`${orgId} ${bucketKey(b)}`) ?? 0);
      if (n > 0) out.push({ orgId, bucket: b, n });
    }
  }
  return out;
}

/** Pooled sandboxes above their bucket's size now (a window that ended): the newest of each bucket's surplus. */
export function surplus(kept: PooledSandbox[], sizeOf: (orgId: string, b: Bucket) => number): PooledSandbox[] {
  const by = new Map<string, PooledSandbox[]>();
  for (const p of kept) by.set(`${p.orgId} ${p.key}`, [...(by.get(`${p.orgId} ${p.key}`) ?? []), p]);
  const out: PooledSandbox[] = [];
  for (const rows of by.values()) {
    const b = parseBucketKey(rows[0]!.key);
    const size = b ? sizeOf(rows[0]!.orgId, b) : 0;
    // Ready ones first (one still starting would fail its fill and back its bucket off), the newest of each.
    const order = (x: PooledSandbox) => (x.state === 'running' ? 0 : 1);
    if (rows.length > size) out.push(...rows.sort((x, y) => order(x) - order(y) || y.createdAt.getTime() - x.createdAt.getTime()).slice(0, rows.length - size));
  }
  return out;
}

export type KeeperDeps = {
  fill: (orgId: string, b: Bucket) => Promise<string | null>;
  /** Deletes a pooled sandbox only if it is still pooled (retirePooled): false when a create claimed it first. */
  retire: (orgId: string, id: string, why: string) => Promise<boolean>;
  /** The region's room (browsers/poolCapacity.ts regionRoom): pooled sandboxes stay within its share and floor. */
  room?: () => Promise<RegionRoom>;
};

/** Fills at once, per org and in all; per org and in all while a window fills its burst. */
const FILLS_PER_ORG = 2, FILLS_ALL = 6, FILLS_PER_ORG_WINDOW = 10, FILLS_ALL_WINDOW = 12;
/** The region share a window's fills may spend (the others keep browsers.warm_pool_max_region_share; 0 stops both). */
const WINDOW_REGION_SHARE = 0.6;
/** Retires at once, and at most per pass: a window's end retires its surplus a batch at a time. */
const RETIRE_PARALLEL = 8, RETIRE_PER_PASS = 64;
/** A window's fill backoff never waits longer than this: its burst comes at a fixed time. */
const WINDOW_BACKOFF_MAX_MS = 60_000;
/** Fills started per window instance, "<org> <bucket key> <window start ms>", in region_state so a new leader does
 *  not fill a window again after its burst. A failed fill gives its count back. */
export const WINDOW_FILLS_KEY = 'sandboxes.warm_pool.window_fills';
const windowFills = new Map<string, number>();
let windowFillsDirty = false;
const orgInflight = new Map<string, number>();
const bucketInflight = new Map<string, number>();
const backoff = new Map<string, { until: number; ms: number }>();
const BACKOFF_MS = 30_000, BACKOFF_MAX_MS = 10 * 60_000;
const bump = (m: Map<string, number>, k: string, d: number) => m.set(k, Math.max(0, (m.get(k) ?? 0) + d));

/** Whether this process read windowFills from region_state since it became the leader: once, then its own counts
 *  (which fills it started and which gave theirs back) are the truth it saves. */
let windowFillsLoaded = false;

async function loadWindowFills(now: number): Promise<void> {
  if (!windowFillsLoaded) {
    const rows = await db.execute(sql`SELECT value FROM ${regionState} WHERE key = ${WINDOW_FILLS_KEY} LIMIT 1`) as Array<{ value: unknown }>;
    const v = rows[0]?.value;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, n] of Object.entries(v)) if (typeof n === 'number') windowFills.set(k, n);
    }
    windowFillsLoaded = true;
  }
  for (const k of windowFills.keys()) if (Number(k.split(' ').pop()) < now - 2 * 86_400_000) { windowFills.delete(k); windowFillsDirty = true; }
}
async function saveWindowFills(): Promise<void> {
  // Never before this process read the row: its counts alone would replace the region's record.
  if (!windowFillsDirty || !windowFillsLoaded) return;
  // Clean before the snapshot: a fill that fails while this write is in flight marks it dirty again for the next.
  windowFillsDirty = false;
  const value = Object.fromEntries(windowFills);
  try {
    await db.insert(regionState).values({ key: WINDOW_FILLS_KEY, value, updatedBy: 'sandbox-pool' })
      .onConflictDoUpdate({ target: regionState.key, set: { value, updatedBy: 'sandbox-pool', updatedAt: new Date() } });
  } catch (e) { windowFillsDirty = true; throw e; }
}

/** The host each template is pinned to, if any, and its region. Unread (a database error): no pin known. */
async function templateHomes(ids: string[]): Promise<Map<string, { hostId: string | null; region: string | null }>> {
  const rows = await db.select({ id: templates.id, hostId: templates.hostId, region: templates.region }).from(templates)
    .where(inArray(templates.id, ids)).catch(() => []);
  return new Map(rows.map((t) => [t.id, t]));
}

/** Runs `retire` over `list` RETIRE_PARALLEL at a time, at most RETIRE_PER_PASS; the ids it retired. */
async function retireAll(deps: KeeperDeps, list: Array<{ p: PooledSandbox; why: string }>): Promise<string[]> {
  const done: string[] = [];
  const todo = list.slice(0, RETIRE_PER_PASS);
  for (let i = 0; i < todo.length; i += RETIRE_PARALLEL) {
    await Promise.all(todo.slice(i, i + RETIRE_PARALLEL).map(async ({ p, why }) => {
      if (await deps.retire(p.orgId, p.id, why).catch((e) => { console.warn(`[sandbox-pool] retiring ${p.id}: ${(e as Error).message}`); return false; })) done.push(p.id);
    }));
  }
  return done;
}

/**
 * One pass: retire what must go, then start the fills each granted org's buckets need. The fills run on.
 * Pooled sandboxes count against no org's pool until claimed, so the region bounds them, as the browser
 * pool's (browsers/poolCapacity.ts fillBudget): at most browsers.warm_pool_max_region_share of the region's
 * allocatable vCPU (a window's fills WINDOW_REGION_SHARE, from their own budget), never leaving it less than
 * browsers.warm_pool_min_free_vcpu free for creates. One org's pooled vCPU plus what it runs stays within its own
 * cap (orgPoolLimits maxTotalCpu).
 */
export async function keepSandboxPoolsOnce(deps: KeeperDeps, now = Date.now()): Promise<{ retired: string[]; started: number; budget: number }> {
  await flushDemand(now).catch((e) => console.warn(`[sandbox-pool] noting demand: ${(e as Error).message}`));
  const granted = sandboxWarmPoolOrgs();
  const demand = await readDemand();
  const wanted = wantedBuckets(demand, granted, now);
  // Each org's open windows' buckets: wanted even when newer buckets pushed them out of its latest MAX_BUCKETS.
  const held = new Map<string, { w: PoolWindow; start: number }>();
  for (const org of granted) {
    const windows = poolWindows(org);
    if (!windows.length) continue;
    for (const [key, win] of windowBuckets(demand[org] ?? {}, windows, now)) {
      held.set(`${org} ${key}`, win);
      const list = wanted.get(org) ?? [];
      if (!list.some((b) => bucketKey(b) === key)) { list.push(win.bucket); wanted.set(org, list); }
    }
  }
  const sizeOf = (orgId: string, b: Bucket) => {
    const own = sandboxWarmPoolSize(orgId);
    const win = held.get(`${orgId} ${bucketKey(b)}`);
    return win ? Math.max(own, win.w.size) : own;
  };
  // Granted orgs, and orgs whose notes are still on record (a grant taken back leaves their pooled ones).
  const rows = await pooledSandboxes([...new Set([...granted, ...Object.keys(demand)])]);
  const toRetire: Array<{ p: PooledSandbox; why: string }> = [];
  for (const p of rows) {
    const why = retireReason(p, wanted, now, held.has(`${p.orgId} ${p.key}`), orgDefaultPool);
    if (why) toRetire.push({ p, why });
  }
  // Above its size now (a window ended, or the org's size went down): ready ones first, the newest.
  const marked = new Set(toRetire.map((x) => x.p.id));
  for (const p of surplus(rows.filter((x) => !marked.has(x.id)), sizeOf)) toRetire.push({ p, why: 'its bucket is above its size now' });
  const retired = await retireAll(deps, toRetire);
  const kept = rows.filter((p) => !retired.includes(p.id) && !marked.has(p.id));
  publishReady(kept, now);
  const needs = fillsNeeded(wanted, kept, sizeOf);
  if (!needs.length) return { retired, started: 0, budget: 0 };
  if (held.size) await loadWindowFills(now).catch((e) => console.warn(`[sandbox-pool] reading window fills: ${(e as Error).message}`));
  // Read only here, on the leader: the create route that imports this module never needs it.
  const { fillBudget, fillPlaceable, maxRegionShare, minFreeVcpu, regionRoom } = await import('./browsers/poolCapacity');
  const room: RegionRoom = await (deps.room ?? (() => regionRoom(needs.flatMap((x) => orgDefaultPool(x.orgId) ?? []))))().catch(() => ({ allocatable: 0, free: 0 }));
  const pooledCpu = kept.reduce((a, p) => a + (p.cpu ?? 0), 0);
  const unplacedCpu = kept.reduce((a, p) => a + (p.placed ? 0 : (p.cpu ?? 0)), 0);
  const share = maxRegionShare();
  let budget = fillBudget(room, pooledCpu, unplacedCpu, share, minFreeVcpu()).cpu;
  let windowBudget = share > 0 ? fillBudget(room, pooledCpu, unplacedCpu, Math.max(share, WINDOW_REGION_SHARE), minFreeVcpu()).cpu : 0;
  // Each org needing fills: what it runs (orgPool.ts, pooled ones left out) plus its pooled vCPU, against its cap.
  const orgCpu = new Map<string, number>();
  const { orgPoolUsage } = await import('./orgPool');
  for (const orgId of new Set(needs.map((x) => x.orgId))) {
    const runs = await orgPoolUsage(db, orgId).then((u) => u.cpu).catch(() => Number.POSITIVE_INFINITY);
    orgCpu.set(orgId, runs + kept.filter((p) => p.orgId === orgId).reduce((a, p) => a + (p.cpu ?? 0), 0));
  }
  // With a GPU host in the region a fill may have no host it can go to (poolCapacity.ts fillPlaceable): each
  // bucket's pin and region are its template's, as the create route resolves them.
  const homes = room.fleet ? await templateHomes(needs.map((x) => x.bucket.templateId)) : null;
  const placeable = (orgId: string, b: Bucket) => {
    const home = homes?.get(b.templateId);
    return fillPlaceable(room, { pools: poolTiers({ pool: orgDefaultPool(orgId) }), hostId: home?.hostId ?? null,
      region: landingRegionFor(normalizeToPublicRegion(b.region) ?? normalizeToPublicRegion(home?.region), PT_REGION) });
  };
  let started = 0, all = [...orgInflight.values()].reduce((a, b) => a + b, 0);
  for (const { orgId, bucket, n } of needs) {
    const k = `${orgId} ${bucketKey(bucket)}`;
    const bo = backoff.get(k);
    if (bo && bo.until > now) continue;
    if (!placeable(orgId, bucket)) continue;
    const orgCap = orgPoolLimits(orgId).maxTotalCpu;
    // A window fills its bucket once: what a burst claimed is made again only up to the org's own size.
    const win = held.get(k) ?? null;
    const wk = win ? `${k} ${win.start}` : null;
    const allowance = win ? Math.max(0, win.w.size + sandboxWarmPoolSize(orgId) - (windowFills.get(wk!) ?? 0)) : Infinity;
    const perOrg = win ? FILLS_PER_ORG_WINDOW : FILLS_PER_ORG, allCap = win ? FILLS_ALL_WINDOW : FILLS_ALL;
    // Fills already started for this bucket may not show as rows yet: n less them, read once (each start below
    // adds to bucketInflight, so a bound read every turn started half of n).
    const want = Math.min(n - (bucketInflight.get(k) ?? 0), allowance);
    for (let i = 0; i < want; i++) {
      if ((orgInflight.get(orgId) ?? 0) >= perOrg || all >= allCap) break;
      if ((orgCpu.get(orgId) ?? 0) + bucket.cpu > orgCap) break;
      if (win ? windowBudget < bucket.cpu : budget < bucket.cpu) break;
      if (win) { windowBudget -= bucket.cpu; budget = Math.min(budget, windowBudget); } else { budget -= bucket.cpu; windowBudget -= bucket.cpu; }
      orgCpu.set(orgId, (orgCpu.get(orgId) ?? 0) + bucket.cpu);
      bump(orgInflight, orgId, 1); bump(bucketInflight, k, 1); all++; started++;
      if (wk) { bump(windowFills, wk, 1); windowFillsDirty = true; }
      void deps.fill(orgId, bucket)
        .then((id) => { if (id) { backoff.delete(k); fillDone(orgId, bucket); } else throw new Error('no sandbox'); })
        .catch((e) => {
          // Its count back: a window's allowance is for sandboxes made, not attempts.
          if (wk) { bump(windowFills, wk, -1); windowFillsDirty = true; }
          // Doubled only once the last backoff ran out: fills failing together back off once, not each in turn.
          const prev = backoff.get(k);
          if (!prev || prev.until <= Date.now()) {
            const ms = Math.min((prev?.ms ?? BACKOFF_MS / 2) * 2, win ? WINDOW_BACKOFF_MAX_MS : BACKOFF_MAX_MS);
            backoff.set(k, { until: Date.now() + ms, ms });
          }
          console.warn(`[sandbox-pool] fill ${k} failed (next in ${Math.round((backoff.get(k)!.until - Date.now()) / 1000)} s): ${(e as Error).message}`);
        })
        .finally(() => { bump(orgInflight, orgId, -1); bump(bucketInflight, k, -1); });
    }
  }
  await saveWindowFills().catch((e) => console.warn(`[sandbox-pool] saving window fills: ${(e as Error).message}`));
  return { retired, started, budget };
}

/**
 * Takes a pooled sandbox out of the pool for deletion, only if it is still pooled: marked retiring (so no
 * claim picks it) under its row lock. A create that claimed it first holds or held that lock and took the
 * pool mark off, so this finds no row and the sandbox is the caller's, never deleted here.
 */
export async function retirePooled(orgId: string, id: string): Promise<boolean> {
  const rows = await db.execute(sql`
    UPDATE sandboxes SET metadata = metadata || '{"pool_retiring": true}'::jsonb
     WHERE id = ${id} AND org_id = ${orgId} AND metadata->>'pool' = 'true' AND deleted_at IS NULL
    RETURNING id`) as Array<{ id: string }>;
  return rows.length > 0;
}

/** The org's own auth for a fill or a retire: the pool is per org, made under its own grants and quota. */
export const poolAuth = (orgId: string): AuthCtx => ({ orgId, apiKeyId: null, role: 'org', orgRole: 'owner' } as AuthCtx);

/** The production keeper: fills and retires through the sandboxes route, in process. */
export async function routeDeps(): Promise<KeeperDeps> {
  const { internalRequest } = await import('./compat/core/dispatch');
  return {
    fill: async (orgId, b) => {
      const res = await internalRequest<{ id?: string; error?: string; code?: string }>(poolAuth(orgId), 'POST', '/', {
        template: b.templateId, cpu: b.cpu, ram_mb: b.ramMb, disk_gb: b.diskGb,
        ...(b.region ? { region: b.region } : {}),
        // Never stopped while it waits: the claim writes the caller's timers.
        auto_stop_minutes: 0, wait: true,
      }, undefined, { sandbox_pool: bucketKey(b) } as never);
      if (res.status >= 300 || !res.body?.id) throw new Error(`create answered ${res.status} ${res.body?.code ?? res.body?.error ?? ''}`.trim());
      return res.body.id;
    },
    retire: async (orgId, id, why) => {
      // Claimed meanwhile: it is the caller's now, never deleted.
      if (!await retirePooled(orgId, id)) return false;
      // DESTROY(sandbox-pool-retire): a pooled sandbox no create claimed (retirePooled marked it while still pooled).
      const res = await internalRequest(poolAuth(orgId), 'DELETE', `/${id}`);
      if (res.status >= 300 && res.status !== 404) throw new Error(`delete answered ${res.status}`);
      console.log(`[sandbox-pool] retired ${id} (${orgId}): ${why}`);
      return true;
    },
  };
}

const REGION_TAG = PT_REGION ? ` (${PT_REGION})` : '';
const TICK_MS = 2_000, OFF_TICK_MS = 60_000;
let started = false, running = false, kicked = false;

/** A claim took a pooled sandbox: the next pass runs at once (on the leader; a no-op elsewhere). */
export function kickSandboxPool(): void { kicked = true; }

/** The region's leader keeps every granted org's pools: every TICK_MS, or at once after a claim. */
export function startSandboxWarmPool(isLeader: () => boolean): void {
  if (started) return;
  started = true;
  let last = 0;
  setInterval(() => {
    if (running) return;
    // Not the leader now: another may fill windows meanwhile, so the next lead reads their counts again.
    if (!isLeader()) {
      if (windowFillsLoaded) { windowFillsLoaded = false; windowFillsDirty = false; windowFills.clear(); }
      return;
    }
    if (!kicked && Date.now() - last < (sandboxWarmPoolOrgs().length ? TICK_MS : OFF_TICK_MS)) return;
    kicked = false; last = Date.now(); running = true;
    routeDeps().then((d) => keepSandboxPoolsOnce(d))
      .then((r) => { if (r.retired.length || r.started) console.log(`[sandbox-pool]${REGION_TAG} ${r.started} fill(s) started, ${r.retired.length} retired`); })
      .catch((e) => console.warn(`[sandbox-pool] keeper${REGION_TAG} failed: ${(e as Error).message}`))
      .finally(() => { running = false; });
  }, 500).unref?.();
}

/** Tests: forget the keeper's in-process state. */
export function __resetSandboxPoolForTests(): void {
  orgInflight.clear(); bucketInflight.clear(); backoff.clear(); windowFills.clear(); windowFillsDirty = false; windowFillsLoaded = false; pendingDemand.clear(); running = false; kicked = false;
  ready.clear(); readyAt = 0; claimsInFlight.clear();
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
}

