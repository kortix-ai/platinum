// Drive sync: every volume's mounts stay in step on their own (all but a
// root disk's and an exclusive mount's, which are the volume's one writer).
//
// Pushing is the mount's background commit. Pulling is this file: when a drive volume's head moves, every live mount that does not serve
// that head yet gets a volume.sync. The host commits what the mount holds,
// then writes the head's changes into the running filesystem file by file, so
// a program with files open is never in the way (an explicit pull swaps the
// whole disk and refuses while anything is open).
//
// A mount has at most one sync waiting: the host reads the newest head when
// the sync runs, so a burst of commits costs one. A head that moves while a
// sync runs is caught when it reports (the head it applied is not head any
// more), and a merge of the mount's own clean commit leaves it current
// (markSubCurrent) rather than behind. A mount whose own commit still waits for its
// merge is sent its sync when that merge lands, not on every head move
// before it, and a head move that changed no file (the new head's index is
// the old one's) sends none: the mounts that showed the old head are
// recorded current at the new one. The reapers call reconcileDriveSync every minute
// as the backstop for a missed trigger (a head moved by another control
// plane, a failed sync, a host that just came back).
//
// A sub_path mount is only behind head when head changed inside its subtree.
// A merge whose jobs all wrote other subtrees records the new head as current
// for it (markSubCurrent), so 40 children each writing their own folder do
// not send each other 39 syncs that each commit, wait for a merge and derive
// a sub_path image, all for bytes that did not change.

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { subPathsOverlap } from './paths';
import { monotonicFactory } from 'ulid';
import { policyFor } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { eachPage, FAN_OUT_PAGE } from './pages';

/** Hosts from this vol_v on run volume.sync. */
export const DRIVE_SYNC_MIN_VOL_V = 3;

/**
 * Sync the live drive mounts `where` picks that are behind head. `holdInFlight`
 * (a volume-wide fan-out): a mount whose own commit still waits for its merge
 * is not sent one yet. Its sync would commit and then wait for that merge
 * before it reads head, so a sync sent now only adds a commit behind the
 * first, and in a burst of head moves every mount did that once per move.
 * Its merge's landing sends it one (completeMerge, scheduleSideCommitsSync),
 * which does not hold back; the minute reconcile backs that up.
 */
async function enqueueStale(where: ReturnType<typeof sql>, holdInFlight = false): Promise<number> {
  const inFlight = holdInFlight
    ? sql`AND NOT EXISTS (
         SELECT 1 FROM volume_merge_jobs j JOIN volume_commits s ON s.id = j.side_commit_id
          WHERE j.volume_id = m.volume_id AND j.state IN ('pending', 'running') AND s.mount_id = m.id)`
    : sql``;
  // A page of receivers per read, each page's commands in one insert.
  return eachPage<{ id: string; sandbox_id: string; host_id: string }>((after) => db.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id FROM volume_mounts m
      JOIN volumes v ON v.id = m.volume_id
      JOIN hosts h ON h.id = m.host_id
      -- Only a running sandbox's mount: one stopping, stopped or deleted is
      -- closed by that transition, which commits what it holds, and its next
      -- start mounts at head.
      JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
     WHERE ${where} AND m.id > ${after}
       AND m.unmounted_at IS NULL AND m.state = 'mounted'
       -- A shared-volume attachment has no device of its own to catch up.
       AND m.share_effective IS DISTINCT FROM 'node'
       -- A root or exclusive mount is the only writer, even on a drive volume.
       AND NOT m.exclusive AND m.mount_path <> '/'
       -- A mount pinned to a ref shows that commit, never the head.
       AND m.pinned_commit_id IS NULL
       AND v.fs_type = 'block' AND v.mount_path IS DISTINCT FROM '/' AND v.deleted_at IS NULL AND v.head_commit_id IS NOT NULL
       AND h.vol_v >= ${DRIVE_SYNC_MIN_VOL_V}
       AND COALESCE(m.sub_current_commit_id, m.mounted_commit_id) IS DISTINCT FROM v.head_commit_id
       AND m.last_commit_id IS DISTINCT FROM v.head_commit_id
       -- One waiting or running: a running sync commits first, waits for
       -- that commit's merge and only then reads head, so the merge of its
       -- own commit (and any head move before it) is in what it applies. A
       -- second one sent for that merge committed again, merged again and
       -- was behind again, for good. A head move after its read is caught
       -- when it reports (hostApi.ts volume.sync), and the minute reconcile
       -- covers a sync whose host died with it.
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.sync' AND c.status IN ('pending', 'in_progress')
            AND c.payload->>'mountId' = m.id)
       ${inFlight}
     ORDER BY m.id LIMIT ${FAN_OUT_PAGE}
  `) as Promise<any[]>,
  (rows) => queueSyncs(rows.map((r) => ({ hostId: r.host_id, sandboxId: r.sandbox_id, payload: { sandboxId: r.sandbox_id, mountId: r.id } }))));
}

const syncIds = monotonicFactory();

/**
 * One volume.sync per receiver, all in one INSERT, then each host woken once.
 * The rows are what enqueueHostCommand writes for the op (volume.sync takes
 * no egress replay, size budget or volume probe): a cmd_<ulid> id, in the
 * receivers' order, pending, with the op's visibility timeout and attempts.
 * One awaited insert per receiver was one round trip each, 100 in a row for
 * a volume on 100 hosts.
 */
export async function queueSyncs(cmds: Array<{ hostId: string; sandboxId: string | null; payload: Record<string, unknown> }>): Promise<void> {
  if (!cmds.length) return;
  const policy = policyFor('volume.sync');
  const recs = cmds.map((c) => ({ id: `cmd_${syncIds()}`, host_id: c.hostId, sandbox_id: c.sandboxId, payload: c.payload }));
  await db.execute(sql`
    INSERT INTO host_commands (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
    SELECT r.id, r.host_id, r.sandbox_id, 'volume.sync', r.payload, 'pending', ${policy.visibilityTimeoutS}::int, ${policy.maxAttempts}::int
      FROM jsonb_to_recordset(${JSON.stringify(recs)}::jsonb) AS r(id text, host_id text, sandbox_id text, payload jsonb)`);
  for (const h of new Set(cmds.map((c) => c.hostId))) wakeHost(h);
}

/** One job of a merge batch, as markSubCurrent weighs it. */
export type MergedJob = {
  /** The subtree the job wrote ('' for the whole volume). */
  subPath: string;
  /** The mount whose side commit it merged, if a mount wrote it. */
  mountId: string | null;
  /** Head took the side commit's files as they were: no conflict copy, overwrite or skip. */
  clean: boolean;
};

/**
 * A merge moved head from `oldHead` to `newHead` with these jobs. A live
 * drive mount that showed `oldHead` shows `newHead` as well when every job
 * is either its own, merged clean, or wrote a subtree that is not its own,
 * nor inside or around it: nothing it shows differs from head.
 *
 * Its own clean job is a change it already holds. Synced for it, the mount
 * committed again (a sync always commits first), that commit merged and
 * moved head, and the mount was behind again: a lone drive mount on prod
 * ran that loop every ~5 s, a sync and two commits each time, all day.
 * Other mounts' subtrees are the sub_path case: 40 children each writing
 * their own folder do not send each other 39 syncs.
 *
 * Called in completeMerge's transaction, under the volume lock, so no other
 * head move interleaves; the position predicate is in the UPDATE itself, so
 * a host report racing it either landed first (and the row no longer
 * matches) or lands after (and clears the column). Returns the mounts
 * marked. Any other head move (a fast commit, a restore) never calls this:
 * every mount is behind then, as before.
 */
export async function markSubCurrent(tx: any, volumeId: string, oldHead: string, newHead: string, jobs: MergedJob[]): Promise<number> {
  if (!jobs.length) return 0;
  const rows = await tx.execute(sql`
    SELECT id, sub_path FROM volume_mounts
     WHERE volume_id = ${volumeId} AND unmounted_at IS NULL AND pinned_commit_id IS NULL
       AND COALESCE(sub_current_commit_id, mounted_commit_id) = ${oldHead}
  `) as Array<{ id: string; sub_path: string }>;
  const ids = rows.filter((r) => jobs.every((j) => (j.mountId === r.id && j.clean) || !subPathsOverlap(r.sub_path, j.subPath)))
    .map((r) => r.id);
  if (!ids.length) return 0;
  // Locked in id order, as the heartbeat's volSave takes them (hostApi.ts
  // hostVolSave), so the two never wait on each other in a cycle.
  await tx.execute(sql`SELECT 1 FROM volume_mounts WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) ORDER BY id FOR NO KEY UPDATE`);
  const done = await tx.execute(sql`
    UPDATE volume_mounts SET sub_current_commit_id = ${newHead}
     WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) AND unmounted_at IS NULL
       AND COALESCE(sub_current_commit_id, mounted_commit_id) = ${oldHead}
     RETURNING id
  `) as any[];
  return done.length;
}

/**
 * Head moved from `oldHead` to `newHead` without any file changing: the new
 * head's file index is the old one's (a commit of a mount at head whose
 * image moved but whose files did not: its mount and unmount rewrite ext4's
 * own metadata). Every live mount that showed `oldHead` shows `newHead` as
 * well, as markSubCurrent records for a subtree no job reached, so none is
 * sent a sync: each would commit, wait for its merge, diff two identical
 * trees and apply nothing. Runs after the head move committed, in a
 * transaction of its own that locks only these rows (in id order, as the
 * heartbeat's volSave takes them): one that waited for the head mover's
 * locks could deadlock with that. A host report racing it either landed
 * first (the row no longer matches) or lands after (and clears the column).
 * Returns the mounts marked.
 */
async function markTreeCurrent(volumeId: string, oldHead: string, newHead: string): Promise<number> {
  return db.transaction(async (tx: any) => {
    const rows = await tx.execute(sql`
      SELECT id FROM volume_mounts
       WHERE volume_id = ${volumeId} AND unmounted_at IS NULL AND pinned_commit_id IS NULL
         AND COALESCE(sub_current_commit_id, mounted_commit_id) = ${oldHead}
       ORDER BY id
       FOR NO KEY UPDATE
    `) as Array<{ id: string }>;
    if (!rows.length) return 0;
    const ids = rows.map((r) => r.id);
    const done = await tx.execute(sql`
      UPDATE volume_mounts SET sub_current_commit_id = ${newHead}
       WHERE id IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) AND unmounted_at IS NULL
         AND COALESCE(sub_current_commit_id, mounted_commit_id) = ${oldHead}
       RETURNING id
    `) as any[];
    return done.length;
  });
}

/**
 * After a head move whose file tree is the previous head's (markTreeCurrent):
 * the mounts that showed the old head are marked current instead of synced.
 * Falls back to the syncs when the marking fails. Never throws.
 */
export async function scheduleDriveSyncSameTree(volumeId: string, oldHead: string, newHead: string): Promise<number> {
  try {
    await markTreeCurrent(volumeId, oldHead, newHead);
  } catch (e: any) {
    console.warn(`[vol] mark mounts current for ${volumeId} at ${newHead}: ${e?.message ?? e}`);
  }
  // Whatever is still behind (a mount that showed an older head, a marking
  // that failed) is synced as after any head move.
  return scheduleDriveSync(volumeId);
}

/**
 * The SET value of sub_current_commit_id for a write of `mounted` as the
 * mounted commit: kept while the mounted commit stays what it was (a repeat
 * report), cleared once it changes, since it only ever described the subtree
 * relative to the commit it was set beside. Every write of mounted_commit_id
 * on a live mount goes with this.
 */
export function clearSubCurrent(mounted: string): SQL {
  return sql`CASE WHEN ${volumeMounts.mountedCommitId} IS DISTINCT FROM ${mounted} THEN NULL ELSE ${volumeMounts.subCurrentCommitId} END`;
}

/** After a head move. Never throws: the minute reconcile covers a failure. */
export async function scheduleDriveSync(volumeId: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.volume_id = ${volumeId}`, true);
  } catch (e: any) {
    console.warn(`[vol] drive sync for ${volumeId}: ${e?.message ?? e}`);
    return 0;
  }
}

/** One mount, after a sync that stopped part way. Never throws. */
export async function scheduleMountSync(mountId: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.id = ${mountId}`);
  } catch (e: any) {
    console.warn(`[vol] drive sync for mount ${mountId}: ${e?.message ?? e}`);
    return 0;
  }
}

/**
 * The mounts that wrote these side commits, once their merge jobs are done:
 * a volume-wide fan-out held their syncs back while the jobs were in flight
 * (enqueueStale), and a mount that keeps committing always has the next one
 * in flight, so this does not hold back. Never throws.
 */
export async function scheduleSideCommitsSync(volumeId: string, sideCommitIds: string[]): Promise<number> {
  if (!sideCommitIds.length) return 0;
  try {
    return await enqueueStale(sql`m.volume_id = ${volumeId} AND m.id IN (
      SELECT c.mount_id FROM volume_commits c WHERE c.id IN (${sql.join(sideCommitIds.map((id) => sql`${id}`), sql`, `)}))`);
  } catch (e: any) {
    console.warn(`[vol] drive sync for ${volumeId}'s merged mounts: ${e?.message ?? e}`);
    return 0;
  }
}

/**
 * The drive mounts of one folder, once an image of it was derived: those
 * that caught up to an earlier image while it was derived, or were told it
 * still was (mounts.ts syncSubimage), are synced again now rather than
 * retrying on their own. Never throws.
 */
export async function scheduleFolderSync(volumeId: string, subPath: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.volume_id = ${volumeId} AND m.sub_path = ${subPath}`);
  } catch (e: any) {
    console.warn(`[vol] drive sync for ${volumeId} /${subPath}: ${e?.message ?? e}`);
    return 0;
  }
}

/** A sandbox's drive mounts, once it is running. Never throws. */
export async function scheduleSandboxSync(sandboxId: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.sandbox_id = ${sandboxId}`);
  } catch (e: any) {
    console.warn(`[vol] drive sync for sandbox ${sandboxId}: ${e?.message ?? e}`);
    return 0;
  }
}

/** Every drive mount that is behind its head. */
export function reconcileDriveSync(): Promise<number> {
  return enqueueStale(sql`true`, true);
}
