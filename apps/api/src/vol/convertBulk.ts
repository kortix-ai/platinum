// Bulk format 1 -> 2 conversion runner (the batch mode over vol/convert.ts).
//
// startConversion converts one volume. This walks every eligible format 1
// volume in scope and feeds them to it a few at a time:
//
//   - eligibility: no writer (vol/convert.ts writers(): a mount row parked or
//     lost by a stop or archive holds nothing; its next start mounts the
//     flipped format), head durable, not a root disk unless allowed, not in flight, not
//     failing repeatedly, not aborted by an operator in the last 24 h.
//   - priority: Vulcan sticky-disk sources (non-fork volumes of the Vulcan
//     orgs) first, then Kortix drive-mode volumes; every other class is opt-in.
//   - limits: per-host and global in-flight counts, and a byte budget per
//     rolling hour. All three are read from host_commands, so a second runner
//     or a restart sees the same load and cannot exceed them.
//   - failures: a volume whose conversions failed (or never verified)
//     `maxAttempts` times in 24 h is skipped and reported; refusals that clear
//     by themselves (mounted, head not durable) are skipped for this run only.
//   - abort: abortBulk ends a volume's conversion before its flip.
//   - resume: nothing here needs a state file to be correct (candidates are
//     "still format 1", load and attempts come from host_commands); the optional
//     progress file is for the operator.
//
// The flip itself happens in the control plane when the host's command
// completes (onConvertCommandComplete); this process only enqueues and watches.
import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { resolveVolume } from './service';
import { abortConversion, passAccepted, preconvertRoot, ROOT_PRECONVERT_MISSES_KEY, startConversion, VOL_CONVERT_OP, VOL_CONVERT_V, writersSql } from './convert';
import { ROOT_MOUNT_PATH } from './rootVolume';

export type BulkClass = 'vulcan_source' | 'kortix_drive' | 'vulcan_fork' | 'kortix_other' | 'other';
/** Priority order: earlier converts first. */
export const BULK_CLASS_ORDER: BulkClass[] = ['vulcan_source', 'kortix_drive', 'vulcan_fork', 'kortix_other', 'other'];
const BULK_DEFAULT_INCLUDE: BulkClass[] = ['vulcan_source', 'kortix_drive'];

export type BulkOpts = {
  /** Org ids or slugs. */
  vulcanOrgs: string[];
  kortixOrgs: string[];
  include: BulkClass[];
  /** Only these volume ids (a hand-picked batch); empty = every volume in scope. */
  only?: string[];
  allowRoot: boolean;
  maxPerHost: number;
  maxInFlight: number;
  /** Logical bytes started per rolling hour; 0 = unlimited. */
  budgetBytesPerHour: number;
  maxAttempts: number;
  /** Stop starting after this many volumes in one run (0 = no cap). */
  maxVolumes: number;
  pollMs: number;
  /** A started conversion with no answer after this long is reported as failed. */
  stuckAfterMs: number;
  batchBlocks?: number;
  parallel?: number;
};

export const bulkDefaults = (o: Partial<BulkOpts> = {}): BulkOpts => ({
  vulcanOrgs: [], kortixOrgs: [], include: BULK_DEFAULT_INCLUDE, allowRoot: false, maxPerHost: 2, maxInFlight: 4,
  budgetBytesPerHour: 200 * 2 ** 30, maxAttempts: 2, maxVolumes: 0, pollMs: 10_000, stuckAfterMs: 5 * 3600_000, ...o,
});

type SkipReason = 'mounted' | 'root_disk' | 'head_not_durable' | 'no_head' | 'retry_limit' | 'in_flight' | 'aborted' | 'out_of_scope';

type BulkRow = {
  volumeId: string; orgId: string; name: string; cls: BulkClass; mountPath: string | null; syncMode: string;
  /** Estimated bytes to read: the volume's logical bytes, else its image size. */
  bytes: number; imageBytes: number; attempts: number; skip: SkipReason | null;
  /** Mount rows parked or lost (no writer): their next attach takes the flipped format. */
  idleRows: number;
};

const arr = (xs: string[]) => sql`ARRAY[${xs.length ? sql.join(xs.map((x) => sql`${x}`), sql`, `) : sql`''`}]::text[]`;

/** Org ids for a mix of ids and slugs. An unknown name is an error: a typo must not silently empty or widen the scope. */
async function resolveOrgs(names: string[]): Promise<string[]> {
  if (!names.length) return [];
  const rows = await db.execute(sql`SELECT id, slug FROM bauth_organization WHERE id = ANY(${arr(names)}) OR slug = ANY(${arr(names)})`) as Array<{ id: string; slug: string | null }>;
  const known = new Set(rows.flatMap((r) => [r.id, r.slug ?? '']));
  const missing = names.filter((n) => !known.has(n));
  if (missing.length) throw new Error(`unknown org: ${missing.join(', ')}`);
  return [...new Set(rows.map((r) => r.id))];
}

export async function listBulkCandidates(opts: BulkOpts, orgs?: { vulcan: string[]; kortix: string[] }): Promise<BulkRow[]> {
  const vulcan = orgs?.vulcan ?? await resolveOrgs(opts.vulcanOrgs);
  const kortix = orgs?.kortix ?? await resolveOrgs(opts.kortixOrgs);
  const rows = await db.execute(sql`
    SELECT v.id, v.org_id, v.name, v.mount_path, v.sync_mode, v.head_commit_id, v.durable_seq, v.commit_seq,
           c.size_bytes AS image_bytes, v.logical_bytes,
           CASE WHEN v.org_id = ANY(${arr(vulcan)}) AND v.forked_from_volume_id IS NULL THEN 'vulcan_source'
                WHEN v.org_id = ANY(${arr(vulcan)}) THEN 'vulcan_fork'
                -- sync_mode no longer changes how a volume syncs; here it is only
                -- the label it was created with, which tells a drive from a workspace.
                WHEN v.org_id = ANY(${arr(kortix)}) AND v.sync_mode = 'drive' THEN 'kortix_drive'
                WHEN v.org_id = ANY(${arr(kortix)}) THEN 'kortix_other'
                ELSE 'other' END AS cls,
           ${writersSql('v.id')} AS writers,
           (SELECT count(*) FROM volume_mounts m WHERE m.volume_id = v.id AND m.unmounted_at IS NULL AND m.state IN ('parked', 'lost')) AS idle_rows,
           EXISTS (SELECT 1 FROM host_commands h WHERE h.op = ${VOL_CONVERT_OP} AND h.payload->>'aborted' = 'true' AND h.payload->>'volumeId' = v.id
                    AND h.created_at > now() - interval '24 hours') AS aborted,
           EXISTS (SELECT 1 FROM host_commands h WHERE h.op = ${VOL_CONVERT_OP} AND h.status IN ('pending', 'in_progress')
                    AND h.payload->>'volumeId' = v.id AND COALESCE((h.payload->>'verifyOnly')::boolean, false) = false) AS in_flight,
           (SELECT count(*) FROM host_commands h WHERE h.op = ${VOL_CONVERT_OP} AND h.payload->>'volumeId' = v.id
               AND COALESCE((h.payload->>'verifyOnly')::boolean, false) = false AND h.created_at > now() - interval '24 hours'
               AND (h.status = 'failed' OR (h.status = 'done' AND COALESCE(h.result->>'verified', '') <> 'true'))) AS attempts
      FROM volumes v LEFT JOIN volume_commits c ON c.id = v.head_commit_id
     WHERE v.deleted_at IS NULL AND v.driver = 'vold' AND COALESCE(v.vol_format, 1) = 1
       AND ${opts.only?.length ? sql`v.id = ANY(${arr(opts.only)})` : sql`true`}
  `) as Array<any>;
  const include = new Set(opts.include);
  const out: BulkRow[] = rows.map((r) => {
    const imageBytes = Number(r.image_bytes ?? 0);
    const bytes = Number(r.logical_bytes) > 0 ? Number(r.logical_bytes) : imageBytes;
    let skip: SkipReason | null = null;
    if (!include.has(r.cls)) skip = 'out_of_scope';
    else if (!r.head_commit_id || !(imageBytes > 0)) skip = 'no_head';
    else if (r.mount_path === ROOT_MOUNT_PATH && !opts.allowRoot) skip = 'root_disk';
    else if (r.in_flight) skip = 'in_flight';
    else if (r.aborted) skip = 'aborted';
    else if (Number(r.attempts) >= opts.maxAttempts) skip = 'retry_limit';
    else if (Number(r.writers) > 0) skip = 'mounted';
    else if (Number(r.durable_seq) < Number(r.commit_seq)) skip = 'head_not_durable';
    return { volumeId: r.id, orgId: r.org_id, name: r.name, cls: r.cls, mountPath: r.mount_path, syncMode: r.sync_mode, bytes, imageBytes, attempts: Number(r.attempts), skip, idleRows: Number(r.idle_rows) };
  });
  // Class priority, then smallest first: the quick ones bank progress while the
  // big ones wait for budget.
  out.sort((a, b) => BULK_CLASS_ORDER.indexOf(a.cls) - BULK_CLASS_ORDER.indexOf(b.cls) || a.bytes - b.bytes || a.volumeId.localeCompare(b.volumeId));
  return out;
}

type BulkPlan = {
  eligible: BulkRow[];
  /** Every skipped volume in scope, with its reason. */
  skippedRows: BulkRow[];
  skipped: Record<string, number>;
  /** Eligible volumes and bytes per class. */
  perClass: Record<string, { volumes: number; bytes: number }>;
  totalBytes: number;
  /** Hours the budget needs for everything eligible (null if unlimited). */
  hours: number | null;
  /** Volumes per budget hour, in the order they would start. */
  schedule: Array<{ hour: number; volumes: number; bytes: number }>;
};

export function buildPlan(rows: BulkRow[], opts: Pick<BulkOpts, 'budgetBytesPerHour'>): BulkPlan {
  const eligible = rows.filter((r) => !r.skip);
  const skipped: Record<string, number> = {};
  for (const r of rows) if (r.skip) skipped[r.skip] = (skipped[r.skip] ?? 0) + 1;
  const perClass: BulkPlan['perClass'] = {};
  for (const r of eligible) {
    const c = (perClass[r.cls] ??= { volumes: 0, bytes: 0 });
    c.volumes++; c.bytes += r.bytes;
  }
  const schedule: BulkPlan['schedule'] = [];
  let used = 0; let hour = 0;
  for (const r of eligible) {
    // The runner's rule: a volume starts if it fits the hour, or the hour is
    // still empty (a volume bigger than the budget is not starved).
    if (opts.budgetBytesPerHour > 0 && used > 0 && used + r.bytes > opts.budgetBytesPerHour) { hour++; used = 0; }
    const slot = schedule[hour] ?? (schedule[hour] = { hour: hour + 1, volumes: 0, bytes: 0 });
    slot.volumes++; slot.bytes += r.bytes; used += r.bytes;
  }
  const totalBytes = eligible.reduce((a, r) => a + r.bytes, 0);
  return { eligible, skippedRows: rows.filter((r) => r.skip && r.skip !== 'out_of_scope'), skipped, perClass, totalBytes, hours: opts.budgetBytesPerHour > 0 ? schedule.length : null, schedule };
}

export const gib = (n: number) => `${(n / 2 ** 30).toFixed(2)} GiB`;

/** What the runner does with an eligible volume, in words. */
const actionOf = (r: BulkRow): string => `convert, flip${r.idleRows ? ` (${r.idleRows} parked/lost rows take format 2 at their next start)` : ''}`;

/**
 * Ends the conversions of these volumes before their flips (abortConversion):
 * each stays format 1, and the runner skips it for 24 h.
 */
export async function abortBulk(volumeIds: string[], log: (s: string) => void = console.log): Promise<void> {
  for (const id of volumeIds) {
    const r = await abortConversion(id);
    if (r.volFormat === null) log(`[bulk] abort ${id}: no such volume`);
    else if (r.volFormat >= 2) log(`[bulk] abort ${id}: already format 2 (a flip is not taken back)`);
    else log(`[bulk] abort ${id}: ${r.cancelled ? `aborted ${r.cancelled} conversion(s); stays format 1 (one a host runs finishes there, counted, and flips nothing)` : 'no conversion in flight; stays format 1'}`);
  }
}

export function renderPlan(plan: BulkPlan, opts: BulkOpts, rowLimit = 50): string {
  const L: string[] = [];
  L.push(`bulk convert plan (dry run): ${plan.eligible.length} volumes, ${gib(plan.totalBytes)}`);
  for (const c of BULK_CLASS_ORDER) if (plan.perClass[c]) L.push(`  ${c.padEnd(14)} ${String(plan.perClass[c].volumes).padStart(6)} volumes  ${gib(plan.perClass[c].bytes).padStart(12)}`);
  const sk = Object.entries(plan.skipped).map(([k, v]) => `${k}=${v}`).join(' ');
  L.push(`  skipped: ${sk || 'none'}`);
  L.push(`  limits: ${opts.maxInFlight} in flight, ${opts.maxPerHost} per host, budget ${opts.budgetBytesPerHour > 0 ? `${gib(opts.budgetBytesPerHour)}/h` : 'unlimited'}`);
  if (plan.hours !== null && plan.schedule.length) L.push(`  at the budget: ${plan.hours} hour(s) (hour 1: ${plan.schedule[0].volumes} volumes, ${gib(plan.schedule[0].bytes)})`);
  const idle = plan.eligible.filter((r) => r.idleRows > 0);
  L.push(`  ${idle.length} of them have parked/lost mount rows (${idle.reduce((a, r) => a + r.idleRows, 0)} rows): those sandboxes stay down and mount format 2 at their next start`);
  L.push('', 'order  class           volume                              org                             size         action');
  plan.eligible.slice(0, rowLimit).forEach((r, i) =>
    L.push(`${String(i + 1).padStart(5)}  ${r.cls.padEnd(14)}  ${r.volumeId.padEnd(34)}  ${r.orgId.slice(0, 30).padEnd(30)}  ${gib(r.bytes).padStart(11)}  ${actionOf(r)}`));
  if (plan.eligible.length > rowLimit) L.push(`  ... ${plan.eligible.length - rowLimit} more`);
  if (plan.skippedRows.length) {
    L.push('', 'skipped (in scope)');
    plan.skippedRows.slice(0, rowLimit).forEach((r) => L.push(`       ${r.cls.padEnd(14)}  ${r.volumeId.padEnd(34)}  ${r.orgId.slice(0, 30).padEnd(30)}  ${gib(r.bytes).padStart(11)}  ${r.skip}`));
    if (plan.skippedRows.length > rowLimit) L.push(`  ... ${plan.skippedRows.length - rowLimit} more`);
  }
  return L.join('\n');
}

/** Bytes started in the last hour, and conversions in flight in total and per host.
 *  Round 1 commands are charged; a resume of a verified volume is also round 1, so it is
 *  charged again (deliberately conservative: it can only delay, never overspend, the budget). */
export async function currentLoad(): Promise<{ usedBytes: number; inFlight: number; perHost: Record<string, number> }> {
  const [u] = await db.execute(sql`
    SELECT COALESCE(sum(COALESCE(NULLIF(v.logical_bytes, 0), (h.payload->'commit'->>'sizeBytes')::bigint, 0)), 0) AS n
      FROM host_commands h LEFT JOIN volumes v ON v.id = h.payload->>'volumeId'
     WHERE h.op = ${VOL_CONVERT_OP} AND h.created_at > now() - interval '1 hour'
       AND COALESCE((h.payload->>'verifyOnly')::boolean, false) = false AND COALESCE((h.payload->>'round')::int, 1) = 1
  `) as Array<{ n: string | number }>;
  const rows = await db.execute(sql`
    SELECT host_id, count(*) AS n FROM host_commands
     WHERE op = ${VOL_CONVERT_OP} AND status IN ('pending', 'in_progress') AND COALESCE((payload->>'verifyOnly')::boolean, false) = false
     GROUP BY host_id
  `) as Array<{ host_id: string; n: string | number }>;
  const perHost: Record<string, number> = {};
  let inFlight = 0;
  for (const r of rows) { perHost[r.host_id] = Number(r.n); inFlight += Number(r.n); }
  return { usedBytes: Number(u?.n ?? 0), inFlight, perHost };
}

/** Ready hosts that advertise the conversion op (the volume's own checks happen in startConversion). */
async function convertHosts(): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT h.id FROM hosts h
     WHERE h.state = 'ready' AND h.vol_v >= 1 AND h.last_heartbeat > now() - interval '60 seconds'
       AND COALESCE(h.metadata->>'cordoned', '') <> 'true'
       AND COALESCE((h.metadata->>'volChunkV')::int, 0) >= 1 AND COALESCE((h.metadata->>'volConvertV')::int, 0) >= ${VOL_CONVERT_V}
  `) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

type BulkFailure = { volumeId: string; orgId: string; code: string; error: string };
type BulkProgress = {
  startedAt: string; updatedAt: string; started: number; converted: number; failed: BulkFailure[];
  /** Refusals that clear on their own, counted once per volume. */
  deferred: Record<string, number>; startedBytes: number; convertedBytes: number; inFlight: number; remaining: number; done: boolean; stopped?: string;
};

type Tracked = { row: BulkRow; commandId: string; hostId: string; startedAt: number; resumes: number };

/**
 * Run until nothing eligible is left (or maxVolumes / shouldStop). `onProgress`
 * gets a snapshot after every pass; `sleep` is injectable for tests.
 */
export async function runBulkConvert(
  opts: BulkOpts,
  hooks: { onProgress?: (p: BulkProgress) => void | Promise<void>; sleep?: (ms: number) => Promise<void>; shouldStop?: () => boolean; log?: (s: string) => void; settleMs?: number } = {},
): Promise<BulkProgress> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = hooks.log ?? ((s: string) => console.log(s));
  const settleMs = hooks.settleMs ?? 15_000;
  const vulcan = await resolveOrgs(opts.vulcanOrgs);
  const kortix = await resolveOrgs(opts.kortixOrgs);
  const prog: BulkProgress = { startedAt: new Date().toISOString(), updatedAt: '', started: 0, converted: 0, failed: [], deferred: {}, startedBytes: 0, convertedBytes: 0, inFlight: 0, remaining: 0, done: false };
  const tracked = new Map<string, Tracked>();
  const deferred = new Set<string>();   // refused: not retried by this run
  const failedIds = new Set<string>();

  const fail = (t: Tracked, code: string, error: string) => {
    tracked.delete(t.row.volumeId); failedIds.add(t.row.volumeId);
    prog.failed.push({ volumeId: t.row.volumeId, orgId: t.row.orgId, code, error });
    log(`[bulk] FAILED ${t.row.volumeId} (${code}): ${error}`);
  };
  const converted = (t: Tracked) => {
    tracked.delete(t.row.volumeId); prog.converted++; prog.convertedBytes += t.row.bytes;
    log(`[bulk] converted ${t.row.volumeId} (${gib(t.row.bytes)})`);
  };
  const open = async () => (await listBulkCandidates(opts, { vulcan, kortix })).filter((r) => !r.skip && !deferred.has(r.volumeId) && !failedIds.has(r.volumeId) && !tracked.has(r.volumeId));

  // What became of the volumes this run started.
  const reconcile = async () => {
    for (const t of [...tracked.values()]) {
      const [v] = await db.execute(sql`SELECT vol_format, deleted_at FROM volumes WHERE id = ${t.row.volumeId}`) as Array<{ vol_format: number | null; deleted_at: unknown }>;
      if (!v || v.deleted_at) { tracked.delete(t.row.volumeId); continue; }
      if (Number(v.vol_format ?? 1) >= 2) { converted(t); continue; }
      const [live] = await db.execute(sql`
        SELECT id FROM host_commands WHERE op = ${VOL_CONVERT_OP} AND payload->>'volumeId' = ${t.row.volumeId}
           AND status IN ('pending', 'in_progress') AND COALESCE((payload->>'verifyOnly')::boolean, false) = false LIMIT 1
      `) as Array<{ id: string }>;
      if (live) {
        if (Date.now() - t.startedAt > opts.stuckAfterMs) fail(t, 'stuck', `no answer after ${Math.round((Date.now() - t.startedAt) / 60000)} min`);
        continue;
      }
      // No command left and still format 1: failed, never verified, or verified but not flipped.
      const [last] = await db.execute(sql`
        SELECT status, error_message, result, finished_at, payload FROM host_commands
         WHERE op = ${VOL_CONVERT_OP} AND payload->>'volumeId' = ${t.row.volumeId} AND COALESCE((payload->>'verifyOnly')::boolean, false) = false
         ORDER BY created_at DESC LIMIT 1
      `) as Array<{ status: string; error_message: string | null; result: any; finished_at: Date | null; payload: any }>;
      // The control plane runs the flip and any next round as it records the answer; give it a moment.
      if (last?.finished_at && Date.now() - new Date(last.finished_at).getTime() < settleMs) continue;
      if (last?.payload?.aborted === true) { fail(t, 'aborted', last.error_message ?? 'aborted by an operator'); continue; }
      if (last?.status === 'failed') { fail(t, 'host_failed', last.error_message ?? 'host command failed'); continue; }
      if (last?.status === 'done' && last.result?.verified !== true) { fail(t, 'not_verified', `${last.result?.failed ?? '?'} blocks failed verification`); continue; }
      if (t.resumes >= 2) { fail(t, 'not_flipped', 'verified, but the head kept moving or the volume was mounted'); continue; }
      // Verified but not flipped (head moved, or the control plane restarted): asking again flips it or converts the delta.
      t.resumes++;
      const vol = await resolveVolume(t.row.orgId, t.row.volumeId);
      const again = vol ? await startConversion(vol, { hostId: t.hostId, allowRoot: opts.allowRoot, batchBlocks: opts.batchBlocks, parallel: opts.parallel }) : null;
      if (!again) tracked.delete(t.row.volumeId);
      else if (!again.ok) fail(t, again.refusal.code, again.refusal.error);
      else if (again.state === 'converted' || again.state === 'flipped') converted(t);
      else t.startedAt = Date.now();
    }
  };

  const startMore = async (): Promise<'ok' | 'no_host' | 'capped'> => {
    const load = await currentLoad();
    let used = load.usedBytes; let inFlight = load.inFlight; const perHost = { ...load.perHost };
    const rows = await open();
    prog.remaining = rows.length;
    const hosts = await convertHosts();
    if (!hosts.length) return 'no_host';
    for (const r of rows) {
      if (opts.maxVolumes > 0 && prog.started >= opts.maxVolumes) return 'capped';
      if (inFlight >= opts.maxInFlight) break;
      if (opts.budgetBytesPerHour > 0 && used > 0 && used + r.bytes > opts.budgetBytesPerHour) continue;
      const [vrow] = await db.execute(sql`SELECT gateway_host_id FROM volumes WHERE id = ${r.volumeId}`) as Array<{ gateway_host_id: string | null }>;
      const order = hosts.filter((h) => (perHost[h] ?? 0) < opts.maxPerHost)
        .sort((a, b) => Number(b === vrow?.gateway_host_id) - Number(a === vrow?.gateway_host_id) || (perHost[a] ?? 0) - (perHost[b] ?? 0));
      if (!order.length) break;
      const vol = await resolveVolume(r.orgId, r.volumeId);
      if (!vol) continue;
      let res: Awaited<ReturnType<typeof startConversion>> | null = null;
      for (const h of order) {
        res = await startConversion(vol, { hostId: h, allowRoot: opts.allowRoot, batchBlocks: opts.batchBlocks, parallel: opts.parallel });
        // This host cannot take this volume (another object store, ...): try the next one.
        if (res.ok || res.refusal.code !== 'unavailable') break;
      }
      if (!res) continue;
      if (!res.ok) {
        deferred.add(r.volumeId);
        prog.deferred[res.refusal.code] = (prog.deferred[res.refusal.code] ?? 0) + 1;
        continue;
      }
      if (res.state === 'converted' || res.state === 'flipped') { prog.converted++; prog.convertedBytes += r.bytes; deferred.add(r.volumeId); continue; }
      prog.started++; prog.startedBytes += r.bytes; inFlight++; used += r.bytes;
      perHost[res.hostId] = (perHost[res.hostId] ?? 0) + 1;
      tracked.set(r.volumeId, { row: r, commandId: res.commandId, hostId: res.hostId, startedAt: Date.now(), resumes: 0 });
      log(`[bulk] started ${r.volumeId} [${r.cls}] ${gib(r.bytes)} on ${res.hostId}`);
    }
    return 'ok';
  };

  for (;;) {
    await reconcile();
    const stopping = hooks.shouldStop?.() === true;
    const st = stopping ? 'ok' : await startMore();
    prog.inFlight = tracked.size;
    prog.updatedAt = new Date().toISOString();
    if (st === 'no_host') prog.stopped = 'no host advertises volume.gateway.convert; waiting';
    else delete prog.stopped;
    await hooks.onProgress?.(prog);
    if (stopping) { prog.done = true; prog.stopped = 'stopped by signal'; await hooks.onProgress?.(prog); return prog; }
    // Finished: nothing in flight and either the volume cap is reached or nothing
    // is left to start. What is left only because of the hourly budget is waited out.
    if (tracked.size === 0 && (st === 'capped' || (st === 'ok' && (await open()).length === 0))) {
      prog.done = true; prog.remaining = 0; await hooks.onProgress?.(prog); return prog;
    }
    await sleep(opts.pollMs);
  }
}

type PreconvertOutcome = { volumeId: string; state: 'flipped' | 'gone' | 'not_root'; passes: number };

/**
 * Keeps each root disk's newest durable commit converted (no flip) until its
 * sandbox's next natural start flips it (vol/convert.ts convertRootAtStart):
 * a pass, then `intervalMs`, then a pass of what changed. A root disk that
 * stops being one, or is flipped or deleted, leaves the loop. The sandbox is
 * never touched: a pass reads committed images only.
 */
export async function keepRootPreconverted(
  volumeIds: string[], o: { intervalMs: number; hostId?: string | null; batchBlocks?: number; parallel?: number; pollMs?: number },
  hooks: { sleep?: (ms: number) => Promise<void>; log?: (s: string) => void; shouldStop?: () => boolean } = {},
): Promise<PreconvertOutcome[]> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = hooks.log ?? ((s: string) => console.log(s));
  const done: PreconvertOutcome[] = [];
  const passes = new Map(volumeIds.map((id) => [id, 0]));
  const full = new Set<string>();
  // A new run is a new try: holds missed by an earlier one no longer count.
  for (const id of volumeIds) {
    await db.execute(sql`UPDATE sandboxes SET metadata = metadata - ${ROOT_PRECONVERT_MISSES_KEY}::text
       WHERE id = (SELECT sandbox_id FROM volume_mounts WHERE volume_id = ${id} AND mount_path = ${ROOT_MOUNT_PATH} AND unmounted_at IS NULL LIMIT 1)`);
  }
  while (passes.size && !hooks.shouldStop?.()) {
    for (const id of [...passes.keys()]) {
      const [row] = await db.execute(sql`SELECT org_id, deleted_at, COALESCE(vol_format, 1) AS f, mount_path FROM volumes WHERE id = ${id}`) as Array<{ org_id: string; deleted_at: unknown; f: number; mount_path: string | null }>;
      const ended = !row || row.deleted_at ? 'gone' as const : Number(row.f) >= 2 ? 'flipped' as const : row.mount_path !== ROOT_MOUNT_PATH ? 'not_root' as const : null;
      if (ended) {
        log(`[preconvert] ${id}: ${ended} after ${passes.get(id)} pass(es)`);
        done.push({ volumeId: id, state: ended, passes: passes.get(id)! });
        passes.delete(id);
        continue;
      }
      const vol = await resolveVolume(row.org_id, id);
      const started = vol ? await preconvertRoot(vol, { hostId: o.hostId, batchBlocks: o.batchBlocks, parallel: o.parallel, full: full.has(id) }) : null;
      if (!started || !started.ok) { log(`[preconvert] ${id}: not started: ${started && !started.ok ? started.refusal.code : 'no volume'}`); continue; }
      if (started.state === 'converted' || started.state === 'flipped') continue;
      passes.set(id, passes.get(id)! + 1);
      for (;;) {
        const [c] = await db.execute(sql`SELECT status, result, error_message, COALESCE((payload->>'aborted')::boolean, false) AS aborted FROM host_commands WHERE id = ${started.commandId}`) as Array<{ status: string; result: any; error_message: string | null; aborted: boolean }>;
        if (!c || !['pending', 'in_progress'].includes(c.status)) {
          if (passAccepted(c)) {
            full.delete(id);
            log(`[preconvert] ${id}: ${started.commitId} verified: ${c!.result.converted} blocks converted, ${c!.result.baseDistinct ?? 0} already held, ${c!.result.elapsedMs} ms`);
          } else {
            // The base is gone (retention, a failed load), or a verify failed: start over.
            if (/base_unavailable|load base/.test(c?.error_message ?? '') || c?.result?.verified === false) full.add(id);
            log(`[preconvert] ${id}: pass ended ${c?.status ?? 'missing'}: ${c?.error_message ?? `failed=${c?.result?.failed}`}`);
          }
          break;
        }
        if (hooks.shouldStop?.()) break;
        await sleep(o.pollMs ?? 5000);
      }
    }
    if (passes.size && !hooks.shouldStop?.()) await sleep(o.intervalMs);
  }
  return done;
}
