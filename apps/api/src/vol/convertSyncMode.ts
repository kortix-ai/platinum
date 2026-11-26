// Moves block volumes made in 'git' mode to the one sync mode ('drive'), and
// back. volumes.sync_mode is the per-volume marker: every reader already
// branches on it, so a flip of the column is the whole conversion. No commit,
// tag or block is touched, so history, tags, restore and fork read the same
// commits before and after.
//
// A flip is safe only while the volume is quiet, because a running mount was
// sent the payload of the mode it opened in (mounts.ts volMountPayload) and a
// queued merge was decided for the mode its side was written in:
//
//   - no live mount that holds a device: every row with unmounted_at NULL is
//     'parked' (a stopped sandbox: its next boot builds its payload from the
//     new mode) or 'failed' (a held optional mount: its retry does the same);
//   - no ended mount whose host may still commit through it (dirty bytes, or
//     a commit after it ended, inside the 14 days gc.ts keeps such rows);
//   - no merge job that can still land (pending, running, or parked and not
//     superseded), and no open commit intent.
//
// A volume that is not quiet is reported with its reason and left alone; the
// next run tries it again (a Kortix workspace goes quiet when its box stops).
// The check and the flip are one transaction that holds the volume row and
// every live mount row, so a boot re-pointing a parked row (it locks the row,
// mounts.ts bootReads) either lands first and is seen as live, or waits and
// re-points under the new mode. An attach that read the volume before the
// flip and inserts its row after can still open under the old mode's
// payload; that mount then syncs as a drive from the volume's next head move
// (volume.sync runs on any writable mount) and gets the drive payload at its
// next boot. Nothing is lost either way: its commits merge like any other.
//
// A volume moves to drive only for an org that has one sync mode
// (config.ts oneSyncMode, flags.vol_one_sync_mode): with the switch off its
// new volumes are still made in the mode asked, so converting its old ones
// is refused ('one_sync_mode_off') unless the caller forces it. Rollback to
// git is never refused for that reason: it is what turning the switch off
// goes with.
//
// Root disks and shared volumes are never converted (a root disk is its
// volume's one writer; a shared volume has no sync mode). Rollback is the
// same flip to 'git' under the same checks; the conflict copies a drive-mode
// merge made while converted stay as ordinary files.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { oneSyncMode } from '../config';
import { scheduleDriveSync } from './driveSync';

export type SyncModeTarget = 'drive' | 'git';
export type ConvertBlocker = 'one_sync_mode_off' | 'live_mount' | 'ended_mount_unsaved' | 'unmerged_commits' | 'commit_in_flight' | 'root_disk' | 'sharedfs' | 'deleted' | 'not_found';
export type ConvertOutcome = { volumeId: string; outcome: 'converted' | 'already' | 'blocked'; from?: string; to: SyncModeTarget; blocker?: ConvertBlocker };

/** Rows whose mount still holds a device, or may: every live state but parked and failed. */
const LIVE_SQL = sql.raw(`m.unmounted_at IS NULL AND m.state NOT IN ('parked', 'failed')`);
/** An ended mount its host may still commit through (gc.ts keeps it for the same window). */
const ENDED_UNSAVED_SQL = sql.raw(`m.unmounted_at IS NOT NULL AND m.unmounted_at > now() - interval '14 days'
  AND (m.dirty_bytes > 0 OR (m.last_commit_at IS NOT NULL AND m.last_commit_at > m.unmounted_at))`);
/** A merge job that can still land (gc.ts UNRESOLVED_JOB). */
const UNRESOLVED_SQL = sql.raw(`(j.state IN ('pending', 'running') OR (j.state = 'failed' AND j.superseded_at IS NULL))`);

/** Per-volume facts the decision reads, as one SQL row: the counts behind each blocker. */
export function factsSql(volumeId: ReturnType<typeof sql>) {
  return sql`
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL}) AS live_mounts,
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${LIVE_SQL} AND NOT m.read_only AND m.pinned_commit_id IS NULL) AS live_writers,
    (SELECT count(*)::int FROM volume_mounts m WHERE m.volume_id = ${volumeId} AND ${ENDED_UNSAVED_SQL}) AS ended_unsaved,
    (SELECT count(*)::int FROM volume_merge_jobs j WHERE j.volume_id = ${volumeId} AND ${UNRESOLVED_SQL}) AS unmerged,
    (SELECT count(*)::int FROM volume_commit_intents i WHERE i.volume_id = ${volumeId} AND i.state = 'active') AS intents`;
}

export type Facts = { live_mounts: number; live_writers: number; ended_unsaved: number; unmerged: number; intents: number };

/** 'one_sync_mode_off' when a move to drive is for an org without one sync mode and is not forced. */
function switchBlocker(orgId: string, to: SyncModeTarget, force: boolean | undefined): ConvertBlocker | null {
  return to === 'drive' && !force && !oneSyncMode(orgId) ? 'one_sync_mode_off' : null;
}

/** The first reason a volume may not be flipped now, or null. */
export function blockerOf(v: { mount_path: string | null; fs_type: string | null; deleted_at: unknown }, f: Facts): ConvertBlocker | null {
  if (v.deleted_at) return 'deleted';
  if (v.mount_path === '/') return 'root_disk';
  if ((v.fs_type ?? 'block') !== 'block') return 'sharedfs';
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
export async function convertVolumeSyncMode(volumeId: string, to: SyncModeTarget = 'drive', opts: { dryRun?: boolean; force?: boolean } = {}): Promise<ConvertOutcome> {
  const res: ConvertOutcome = await db.transaction(async (tx: any) => {
    const [v] = await tx.execute(sql`SELECT id, org_id, sync_mode, mount_path, fs_type, deleted_at FROM volumes WHERE id = ${volumeId} FOR UPDATE`) as any[];
    if (!v) return { volumeId, outcome: 'blocked', to, blocker: 'not_found' } as ConvertOutcome;
    if (v.sync_mode === to) return { volumeId, outcome: 'already', from: v.sync_mode, to } as ConvertOutcome;
    const off = switchBlocker(v.org_id, to, opts.force);
    if (off) return { volumeId, outcome: 'blocked', from: v.sync_mode, to, blocker: off } as ConvertOutcome;
    // The live rows, held: a boot that re-points one waits for this decision.
    await tx.execute(sql`SELECT id FROM volume_mounts WHERE volume_id = ${volumeId} AND unmounted_at IS NULL ORDER BY id FOR NO KEY UPDATE`);
    const [f] = await tx.execute(sql`SELECT ${factsSql(sql`${volumeId}`)}`) as any[];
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
export async function listSyncModeCandidates(orgs: string[], opts: { from?: SyncModeTarget; only?: string[]; limit?: number; force?: boolean } = {}): Promise<SyncModeCandidate[]> {
  const to: SyncModeTarget = (opts.from ?? 'git') === 'git' ? 'drive' : 'git';
  const arr = (xs: string[]) => sql`ARRAY[${sql.join(xs.map((x) => sql`${x}`), sql`, `)}]::text[]`;
  const rows = await db.execute(sql`
    SELECT v.id, v.org_id, v.name, v.sync_mode, v.mount_path, v.fs_type, v.deleted_at, ${factsSql(sql`v.id`)}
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
  return rows.map((r) => ({
    volumeId: r.id, orgId: r.org_id, name: r.name, syncMode: r.sync_mode, blocker: switchBlocker(r.org_id, to, opts.force) ?? blockerOf(r, r),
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
export async function convertSyncModeBatch(orgs: string[], opts: { to?: SyncModeTarget; only?: string[]; max?: number; dryRun?: boolean; force?: boolean; pauseMs?: number; shouldStop?: () => boolean } = {}): Promise<ConvertOutcome[]> {
  const to = opts.to ?? 'drive';
  const from: SyncModeTarget = to === 'drive' ? 'git' : 'drive';
  const rows = await listSyncModeCandidates(orgs, { from, only: opts.only, force: opts.force });
  const out: ConvertOutcome[] = [];
  let done = 0;
  for (const r of rows) {
    if (opts.shouldStop?.()) break;
    if (opts.max && done >= opts.max) break;
    if (r.blocker) { out.push({ volumeId: r.volumeId, outcome: 'blocked', from: r.syncMode, to, blocker: r.blocker }); continue; }
    const o = await convertVolumeSyncMode(r.volumeId, to, { dryRun: opts.dryRun, force: opts.force });
    out.push(o);
    if (o.outcome === 'converted') done++;
    if (opts.pauseMs) await Bun.sleep(opts.pauseMs);
  }
  return out;
}
