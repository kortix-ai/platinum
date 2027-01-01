// Moves block volumes made in 'git' mode to the one sync mode ('drive'), and
// back. volumes.sync_mode is the per-volume marker: every reader already
// branches on it, so a flip of the column is the whole conversion. No commit,
// tag or block is touched, so history, tags, restore and fork read the same
// commits before and after.
//
// A parked device may resume from vol-meta.json with the old sync policy,
// even when the next boot payload specifies Drive. Wait for every mount to
// end, including parked roots whose volumes.mount_path is null.

import { sql, type SQL } from 'drizzle-orm';
import { cfgBool, K } from '../config';
import { db } from '../db/client';
import { scheduleDriveSync } from './driveSync';

export type SyncModeTarget = 'drive' | 'git';
export type ConvertBlocker = 'busy' | 'unsupported' | 'detach_parked_mount' | 'live_mount' | 'ended_mount_unsaved' | 'unmerged_commits' | 'commit_in_flight' | 'root_disk' | 'sharedfs' | 'deleted' | 'not_found';
export type ConvertOutcome = { volumeId: string; outcome: 'converted' | 'already' | 'blocked'; from?: string; to: SyncModeTarget; blocker?: ConvertBlocker };

const LIVE_SQL = sql.raw(`m.unmounted_at IS NULL`);
// An ended mount may still save. Block known unsaved work and open intents.
// A later Git save on a changed head merges with Drive's keep-both policy.
const ENDED_UNSAVED_SQL = sql.raw(`m.unmounted_at IS NOT NULL
  AND (m.dirty_bytes > 0 OR m.unsaved_since IS NOT NULL OR m.last_commit_at > m.unmounted_at)`);
/** A merge job that can still land (gc.ts UNRESOLVED_JOB). */
const UNRESOLVED_SQL = sql.raw(`(j.state IN ('pending', 'running') OR (j.state = 'failed' AND j.superseded_at IS NULL))`);

/** Per-volume facts the decision reads, as one SQL row: the counts behind each blocker. */
export function factsSql(volumeId: ReturnType<typeof sql>) {
  return sql`
    EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL} AND m.mount_path = '/') AS root_mount,
    EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL} AND m.state = 'parked') AS parked_mount,
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL}) AS live_mounts,
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL} AND NOT m.read_only AND m.pinned_commit_id IS NULL) AS live_writers,
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${ENDED_UNSAVED_SQL}) AS ended_unsaved,
    (SELECT count(*)::int FROM volume_merge_jobs j WHERE j.volume_id = ${volumeId} AND ${UNRESOLVED_SQL}) AS unmerged,
    (SELECT count(*)::int FROM volume_commit_intents i WHERE i.volume_id = ${volumeId} AND i.state = 'active') AS intents`;
}

// This check belongs to mode changes only. A Drive-to-Shared run uses
// factsSql itself while holding the move lease.
function moving(volumeId: ReturnType<typeof sql>) {
  return sql`(EXISTS (SELECT 1 FROM leader_lease WHERE scope = 'drive-to-shared:' || ${volumeId} AND expires_at > now())
    OR EXISTS (SELECT 1 FROM volume_move_recovery WHERE volume_id = ${volumeId}))`;
}

export type Facts = { moving: boolean; root_mount: boolean; parked_mount: boolean; live_mounts: number; live_writers: number; ended_unsaved: number; unmerged: number; intents: number };

/** The first reason a volume may not be flipped now, or null. */
export function blockerOf(v: { mount_path: string | null; fs_type: string | null; deleted_at: unknown }, f: Facts): ConvertBlocker | null {
  if (f.moving) return 'busy';
  if (v.deleted_at) return 'deleted';
  if (v.mount_path === '/' || f.root_mount) return 'root_disk';
  if ((v.fs_type ?? 'block') !== 'block') return 'sharedfs';
  if (f.parked_mount) return 'detach_parked_mount';
  if (Number(f.live_mounts) > 0) return 'live_mount';
  if (Number(f.ended_unsaved) > 0) return 'ended_mount_unsaved';
  if (Number(f.unmerged) > 0) return 'unmerged_commits';
  if (Number(f.intents) > 0) return 'commit_in_flight';
  return null;
}

/**
 * Flip one volume to `to` when it is quiet. Idempotent (a volume already in
 * `to` answers 'already') and safe to repeat after any failure: the check
 * and the flip commit together or not at all.
 */
export async function convertVolumeSyncMode(volumeId: string, to: SyncModeTarget = 'drive', opts: { dryRun?: boolean } = {}): Promise<ConvertOutcome> {
  const res: ConvertOutcome = await db.transaction(async (tx: any) => {
    // Hot attach reads the mode under the shared rootvol lock. Create can
    // already hold the mount FK before taking that lock, so never wait for
    // its KEY SHARE here. An intent takes KEY SHARE too (commits.ts).
    const busy: ConvertOutcome = { volumeId, outcome: 'blocked', to, blocker: 'busy' };
    const [lock] = await tx.execute(sql`SELECT pg_try_advisory_xact_lock(hashtext(${`rootvol:${volumeId}`})) AS acquired`);
    if (!lock.acquired) return busy;
    const [v] = await tx.execute(sql`SELECT id, driver, kind, sync_mode, mount_path, fs_type, deleted_at
      FROM volumes WHERE id = ${volumeId} FOR UPDATE SKIP LOCKED`) as any[];
    if (!v && (await tx.execute(sql`SELECT 1 FROM volumes WHERE id = ${volumeId}`)).length) return busy;
    if (!v) return { volumeId, outcome: 'blocked', to, blocker: 'not_found' } as ConvertOutcome;
    if (v.driver !== 'vold' || v.kind === 'cache') return { volumeId, outcome: 'blocked', to, blocker: 'unsupported' } as ConvertOutcome;
    if (to === 'git' && cfgBool(K.VOL_GIT_DRAIN)) return busy;
    if (v.sync_mode === to) return { volumeId, outcome: 'already', from: v.sync_mode, to } as ConvertOutcome;
    const [f] = await tx.execute(sql`SELECT ${moving(sql`${volumeId}`)} AS moving, ${factsSql(sql`${volumeId}`)}`) as any[];
    const blocker = blockerOf(v, f as Facts);
    if (blocker) return { volumeId, outcome: 'blocked', from: v.sync_mode, to, blocker } as ConvertOutcome;
    if (opts.dryRun) return { volumeId, outcome: 'converted', from: v.sync_mode, to } as ConvertOutcome;
    await tx.execute(sql`UPDATE volumes SET sync_mode = ${to}, updated_at = now() WHERE id = ${volumeId}`);
    return { volumeId, outcome: 'converted', from: v.sync_mode, to } as ConvertOutcome;
  });
  if (res.outcome === 'converted' && !opts.dryRun) {
    console.log(`[vol] sync mode ${volumeId}: ${res.from} -> ${to}`);
    if (to === 'drive') void scheduleDriveSync(volumeId);
  }
  return res;
}

export type SyncModeCandidate = {
  volumeId: string; orgId: string; name: string; syncMode: string; blocker: ConvertBlocker | null;
  liveMounts: number; liveWriters: number; endedUnsaved: number; unmerged: number; intents: number;
};

/** Every block volume of `orgs` (all orgs when empty) still in `from`, with what blocks each now. Read only. */
export async function listSyncModeCandidates(orgs: string[], opts: { from?: SyncModeTarget; only?: string[]; limit?: number } = {}): Promise<SyncModeCandidate[]> {
  const arr = (xs: string[]) => sql`ARRAY[${sql.join(xs.map((x) => sql`${x}`), sql`, `)}]::text[]`;
  const rows = await db.execute(sql`
    SELECT v.id, v.org_id, v.name, v.sync_mode, v.mount_path, v.fs_type, v.deleted_at, ${moving(sql`v.id`)} AS moving, ${factsSql(sql`v.id`)}
      FROM volumes v
     WHERE v.deleted_at IS NULL AND v.driver = 'vold' AND v.sync_mode = ${opts.from ?? 'git'}
       AND COALESCE(v.fs_type, 'block') = 'block' AND v.mount_path IS DISTINCT FROM '/'
       -- a volume cache entry is immutable and never mounted (volcache/service.ts)
       AND v.kind IS DISTINCT FROM 'cache'
       AND ${orgs.length ? sql`v.org_id = ANY(${arr(orgs)})` : sql`true`}
       AND ${opts.only?.length ? sql`v.id = ANY(${arr(opts.only)})` : sql`true`}
     ORDER BY v.org_id, v.id
     ${opts.limit ? sql`LIMIT ${opts.limit}` : sql``}
  `) as any[];
  const rollbackBlocked = opts.from === 'drive' && cfgBool(K.VOL_GIT_DRAIN);
  return rows.map((r) => ({
    volumeId: r.id, orgId: r.org_id, name: r.name, syncMode: r.sync_mode, blocker: rollbackBlocked ? 'busy' : blockerOf(r, r),
    liveMounts: Number(r.live_mounts), liveWriters: Number(r.live_writers), endedUnsaved: Number(r.ended_unsaved),
    unmerged: Number(r.unmerged), intents: Number(r.intents),
  }));
}

export type SyncModeReport = {
  orgs: Array<{ orgId: string; total: number; convertible: number; blocked: Partial<Record<ConvertBlocker, number>>; openForks: number; unmergedCommits: number }>;
  total: number; convertible: number;
};

/** The dry-run report, per org: how many convert now, and how many wait on an open mount (fork) or unmerged commits. */
export function syncModeReport(rows: SyncModeCandidate[]): SyncModeReport {
  const by = new Map<string, SyncModeReport['orgs'][number]>();
  for (const r of rows) {
    const o = by.get(r.orgId) ?? { orgId: r.orgId, total: 0, convertible: 0, blocked: {}, openForks: 0, unmergedCommits: 0 };
    o.total++;
    if (!r.blocker) o.convertible++;
    else o.blocked[r.blocker] = (o.blocked[r.blocker] ?? 0) + 1;
    if (r.liveMounts > 0) o.openForks++;
    if (r.unmerged > 0) o.unmergedCommits++;
    by.set(r.orgId, o);
  }
  const orgs = [...by.values()];
  return { orgs, total: rows.length, convertible: orgs.reduce((n, o) => n + o.convertible, 0) };
}

/**
 * One batch: every quiet candidate of `orgs` flipped to `to`, at most `max`
 * (0: no cap), one transaction each. Resumable: a rerun lists what is still
 * in the old mode. Returns every outcome.
 */
export async function convertSyncModeBatch(orgs: string[], opts: { to?: SyncModeTarget; only?: string[]; max?: number; dryRun?: boolean; pauseMs?: number; shouldStop?: () => boolean } = {}): Promise<ConvertOutcome[]> {
  const to = opts.to ?? 'drive';
  const from: SyncModeTarget = to === 'drive' ? 'git' : 'drive';
  const rows = await listSyncModeCandidates(orgs, { from, only: opts.only });
  const out: ConvertOutcome[] = [];
  let done = 0;
  for (const r of rows) {
    if (opts.shouldStop?.()) break;
    if (opts.max && done >= opts.max) break;
    if (r.blocker) { out.push({ volumeId: r.volumeId, outcome: 'blocked', from: r.syncMode, to, blocker: r.blocker }); continue; }
    const o = await convertVolumeSyncMode(r.volumeId, to, { dryRun: opts.dryRun });
    out.push(o);
    if (o.outcome === 'converted') done++;
    if (opts.pauseMs) await Bun.sleep(opts.pauseMs);
  }
  return out;
}

/**
 * Git block volumes that read quiet now (no blocker blockerOf would name), at
 * most `limit`, by id. Each NOT EXISTS is a probe on the volume's own rows,
 * so a blocked volume costs one index lookup and never fills the batch.
 */
async function quietGitVolumes(scope: SQL, limit: number): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT v.id FROM volumes v
     WHERE v.sync_mode = 'git' AND v.deleted_at IS NULL AND v.driver = 'vold'
       AND COALESCE(v.fs_type, 'block') = 'block' AND v.mount_path IS DISTINCT FROM '/'
       AND v.kind IS DISTINCT FROM 'cache' AND ${scope}
       AND NOT ${moving(sql`v.id`)}
       AND NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.volume_id = v.id AND ((${LIVE_SQL}) OR (${ENDED_UNSAVED_SQL})))
       AND NOT EXISTS (SELECT 1 FROM volume_merge_jobs j WHERE j.volume_id = v.id AND ${UNRESOLVED_SQL})
       AND NOT EXISTS (SELECT 1 FROM volume_commit_intents i WHERE i.volume_id = v.id AND i.state = 'active')
     ORDER BY v.id LIMIT ${limit}
  `) as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** Flip each id to drive under convertVolumeSyncMode's own check; counts. */
async function convertIds(ids: string[]): Promise<{ converted: number; blocked: number }> {
  let converted = 0, blocked = 0;
  for (const id of ids) {
    if (!cfgBool(K.VOL_GIT_DRAIN)) break;
    const o = await convertVolumeSyncMode(id, 'drive');
    if (o.outcome === 'converted') converted++;
    else if (o.outcome === 'blocked') blocked++;
  }
  return { converted, blocked };
}

/** Eager check on sandbox deletion. A parked mount still has a resume path. */
export async function convertWhenQuiet(volumeIds: string[]): Promise<number> {
  if (!cfgBool(K.VOL_GIT_DRAIN) || !volumeIds.length) return 0;
  const arr = sql`ARRAY[${sql.join(volumeIds.map((x) => sql`${x}`), sql`, `)}]::text[]`;
  const { converted } = await convertIds(await quietGitVolumes(sql`v.id = ANY(${arr})`, volumeIds.length));
  return converted;
}

/**
 * One sweep: up to `max` quiet git volumes moved to drive (all orgs, or
 * `orgs`). Logs the counts when it moved or missed any.
 */
export async function convertQuietGitVolumes(opts: { max?: number; orgs?: string[] } = {}): Promise<{ converted: number; blocked: number }> {
  if (!cfgBool(K.VOL_GIT_DRAIN) || opts.orgs?.length === 0) return { converted: 0, blocked: 0 };
  const scope = opts.orgs?.length
    ? sql`v.org_id = ANY(ARRAY[${sql.join(opts.orgs.map((x) => sql`${x}`), sql`, `)}]::text[])`
    : sql`true`;
  const ids = await quietGitVolumes(scope, opts.max ?? 200);
  const r = await convertIds(ids);
  if (r.converted || r.blocked) console.log(`[vol] sync mode sweep: ${ids.length} quiet git volume(s), ${r.converted} converted to drive, ${r.blocked} blocked on recheck`);
  return r;
}
