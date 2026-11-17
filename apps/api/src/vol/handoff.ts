// Publish-and-wait: a handoff barrier between mounts of one volume.
//
// A writer commits and gets a commit id; a reader waits until a mount (or
// every mount attached to a running sandbox) shows a head that contains it.
// Head is a linear chain numbered by `seq`, and a mount's mounted_commit_id is
// the head it last applied (a drive sync reports it once head's files are in
// the guest), so "applied" is mounted seq >= the seq of the first head that
// contains the commit. A mount whose own commit landed on head as is (fast)
// shows that head too: its base counts the same way. So does a sub_path
// mount a merge left current (sub_current_commit_id, driveSync.ts): no change
// since its mounted commit reached its subtree, so it is sent no sync, and it
// already shows that head.

import { and, eq, isNull, sql } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeCommits, volumeMounts } from '../db/schema';
import { VolConflict } from './commits';
import { appliedKey, waitUntil } from './events';
import { ATTACHED_MOUNT_STATES } from './volumeMountState';

/** Mount states attached to a running guest, which a wait on every mount covers. */
const ATTACHED: readonly string[] = ATTACHED_MOUNT_STATES;

/** The longest one wait request holds: under the server's idle timeout. Clients loop. */
export const HANDOFF_MAX_WAIT_MS = 50_000;

export type MountApplied = { mount_id: string; sandbox_id: string; mounted_commit_id: string | null; applied: boolean };
export type WaitResult = { commit_id: string; head_commit_id: string | null; applied: boolean; mounts: MountApplied[] };

/**
 * The seq of the first head commit that contains `commitId`: its own when it
 * is on head, else the merge that took it in. Null while it is still merging.
 */
export async function containingSeq(volumeId: string, commitId: string): Promise<{ seq: number; id: string } | null> {
  const [c] = await db.select({ id: volumeCommits.id, onHead: volumeCommits.onHead, seq: volumeCommits.seq })
    .from(volumeCommits).where(and(eq(volumeCommits.id, commitId), eq(volumeCommits.volumeId, volumeId))).limit(1);
  if (!c) throw new VolConflict(404, 'commit_not_found', `volume has no commit ${commitId}`);
  if (c.onHead && c.seq != null) return { seq: Number(c.seq), id: c.id };
  // A side commit is on head once its merge job is done: the job names the
  // head it produced, or the head it left as is when it changed nothing.
  const rows = await db.execute(sql`
    SELECT c.id, c.seq FROM volume_commits c
     WHERE c.volume_id = ${volumeId} AND c.on_head AND c.seq IS NOT NULL
       AND (c.merged_from @> ${JSON.stringify([commitId])}::jsonb
         OR c.id IN (SELECT j.result_commit_id FROM volume_merge_jobs j WHERE j.side_commit_id = ${commitId} AND j.state = 'done'))
     ORDER BY c.seq LIMIT 1
  `) as Array<{ id: string; seq: string | number }>;
  return rows[0] ? { seq: Number(rows[0].seq), id: rows[0].id } : null;
}

async function mountsApplied(volumeId: string, mountId: string | null, target: number | null): Promise<MountApplied[]> {
  const rows = await db.execute(sql`
    SELECT m.id, m.sandbox_id, m.mounted_commit_id, m.state, m.unmounted_at, GREATEST(c.seq, b.seq, s.seq) AS seq
      FROM volume_mounts m
      LEFT JOIN volume_commits c ON c.id = m.mounted_commit_id AND c.on_head
      LEFT JOIN volume_commits b ON b.id = m.base_commit_id AND b.on_head
      LEFT JOIN volume_commits s ON s.id = m.sub_current_commit_id AND s.on_head
     WHERE m.volume_id = ${volumeId} AND ${mountId ? sql`m.id = ${mountId}` : sql`m.unmounted_at IS NULL`}
  `) as Array<{ id: string; sandbox_id: string; mounted_commit_id: string | null; state: string; unmounted_at: unknown; seq: string | number | null }>;
  if (mountId && (!rows[0] || rows[0].unmounted_at)) {
    throw new VolConflict(404, 'mount_not_found', `volume has no live mount ${mountId}`);
  }
  return rows.filter((r) => mountId || ATTACHED.includes(r.state)).map((r) => ({
    mount_id: r.id, sandbox_id: r.sandbox_id, mounted_commit_id: r.mounted_commit_id,
    applied: target != null && r.seq != null && Number(r.seq) >= target,
  }));
}

/**
 * The backstop between reads while no notify arrives. It stays 250 ms because
 * the notify does not cover every write that can end a wait: notifyVol is
 * in-process only (events.ts; no LISTEN/NOTIFY, commandWake.ts), so a host
 * report or merge that another CP process handles (the second process of a
 * blue-green swap, a host routed to the old one) never wakes this one; and on
 * this process a merge that puts the commit on head notifies headKey, not
 * appliedKey (vol/commits.ts), as do a mount's base and sub_path heads. A
 * longer backstop would be that much added latency on each of those.
 */
const HANDOFF_BACKSTOP_MS = 250;

/**
 * Wait until `mountId` (or every attached mount of the volume) has applied
 * `commitId`, for up to `timeoutMs`. Applied false means the wait ran out, or
 * `signal` aborted (the client went away): then it stops reading at once.
 */
export async function waitApplied(volumeId: string, commitId: string, mountId: string | null, timeoutMs: number, signal?: AbortSignal): Promise<WaitResult> {
  const wait = Math.max(0, Math.min(HANDOFF_MAX_WAIT_MS, timeoutMs));
  type Check = { t: { seq: number; id: string } | null; mounts: MountApplied[]; done: boolean };
  // The first head that contains the commit cannot change once there is one:
  // on_head is never cleared and head seqs only grow (a later head that holds
  // it has a higher seq). So it is read until found, then never again.
  const seen: { target: Check['t']; last: Check | null } = { target: null, last: null };
  const check = async (): Promise<Check> => {
    seen.target ??= await containingSeq(volumeId, commitId);
    const t = seen.target;
    const mounts = await mountsApplied(volumeId, mountId, t?.seq ?? null);
    return (seen.last = { t, mounts, done: t != null && mounts.every((m) => m.applied) });
  };
  // A mount reporting the head it shows wakes this at once (appliedKey);
  // the backstop re-reads for anything that does not notify (above).
  const got = await waitUntil<Check | 'abandoned'>(appliedKey(volumeId), wait, async () => {
    if (signal?.aborted) return 'abandoned';
    const r = await check();
    return r.done ? r : null;
  }, HANDOFF_BACKSTOP_MS);
  if (got === 'abandoned') {
    return { commit_id: commitId, head_commit_id: seen.last?.t?.id ?? null, applied: false, mounts: seen.last?.mounts ?? [] };
  }
  const r = got ?? await check();
  return { commit_id: commitId, head_commit_id: r.t?.id ?? null, applied: r.done, mounts: r.mounts };
}

/** The live mount `mountId` of this volume, or a 404. */
export async function liveMountOf(volumeId: string, mountId: string) {
  const [m] = await db.select().from(volumeMounts)
    .where(and(eq(volumeMounts.id, mountId), eq(volumeMounts.volumeId, volumeId), isNull(volumeMounts.unmountedAt))).limit(1);
  if (!m) throw new VolConflict(404, 'mount_not_found', `volume has no live mount ${mountId}`);
  return m;
}
