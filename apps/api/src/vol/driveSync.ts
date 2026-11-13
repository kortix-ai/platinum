// Drive mode: a volume whose mounts stay in step on their own.
//
// Pushing is the mount's background commit, as in git mode. Pulling is this
// file: when a drive volume's head moves, every live mount that does not serve
// that head yet gets a volume.sync. The host commits what the mount holds,
// then writes the head's changes into the running filesystem file by file, so
// a program with files open is never in the way (a git-mode pull swaps the
// whole disk and refuses while anything is open).
//
// A mount has at most one sync waiting: the host reads the newest head when
// the sync runs, so a burst of commits costs one. A head that moves while a
// sync runs queues the next. A mount whose own commit still waits for its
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
//
// Node replicas (P2). An open node replica is one participant for every node
// attachment on its host: with volNodeShareXnode on for its org and its host
// at VOL_V_REPLICA_SYNC it gets a volume.sync {replicaId, mountId, epoch}
// whenever head moves past what it shows, and its host applies head's changes
// into the replica's host filesystem. The sync's mount report moves the
// replica's mounted_commit_id (vol/hostApi.ts replicaReportMount).

import { sql, type SQL } from 'drizzle-orm';
import { db } from '../db/client';
import { volumeMounts } from '../db/schema';
import { subPathsOverlap } from './paths';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';
import { volNodeShareXnode } from '../config';
import { VOL_V_REPLICA_SYNC } from './meta';

/** Hosts from this vol_v on run volume.sync. */
export const DRIVE_SYNC_MIN_VOL_V = 3;

/** Receivers read per statement by a fan-out: a page, never the whole answer. */
export const FAN_OUT_PAGE = 500;

/**
 * Every row of a read in id order, `size` per statement, each page handed to
 * `on` before the next is read: a fan-out reaches every receiver, not just
 * the first page of them (a bare LIMIT left the rest to the minute
 * reconcile, and with no ORDER BY the same ones each time). `read` returns
 * at most `size` rows with id > after, ordered by id. Returns the rows read.
 */
export async function eachPage<R extends { id: string }>(size: number, read: (after: string) => Promise<R[]>, on: (rows: R[]) => Promise<void>): Promise<number> {
  let after = '';
  let n = 0;
  for (;;) {
    const rows = await read(after);
    if (rows.length) await on(rows);
    n += rows.length;
    if (rows.length < size) return n;
    after = rows[rows.length - 1].id;
  }
}

/**
 * The orgs of the open node replicas `where` (over r) picks for which `on`
 * holds. The org rule is config, not a column: a replica read takes this
 * list as a SQL filter, so rows of orgs it rules out never fill a page.
 */
export async function replicaOrgs(where: SQL, on: (orgId: string) => boolean): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT DISTINCT r.org_id FROM volume_node_replicas r WHERE ${where} AND r.closed_at IS NULL AND r.state = 'open'
  `) as Array<{ org_id: string }>;
  return rows.map((r) => r.org_id).filter(on);
}

/** `col = ANY(orgs)` as one parameter, whatever the list's length. */
export function inOrgs(col: SQL, orgs: string[]): SQL {
  return sql`${col} = ANY(string_to_array(${orgs.join(',')}::text, ','))`;
}

/**
 * Sync the live drive mounts `where` picks that are behind head. `holdInFlight`
 * (a volume-wide fan-out): a mount whose own commit still waits for its merge
 * is not sent one yet. Its sync would commit and then wait for that merge
 * before it reads head, so a sync sent now only adds a commit behind the
 * first, and in a burst of head moves every mount did that once per move.
 * Its merge's landing sends it one (completeMerge, scheduleSideCommitsSync),
 * which does not hold back; the minute reconcile backs that up.
 */
async function enqueueStale(where: ReturnType<typeof sql>, replicaWhere: SQL | null = null, holdInFlight = false): Promise<number> {
  const inFlight = holdInFlight
    ? sql`AND NOT EXISTS (
         SELECT 1 FROM volume_merge_jobs j JOIN volume_commits s ON s.id = j.side_commit_id
          WHERE j.volume_id = m.volume_id AND j.state IN ('pending', 'running') AND s.mount_id = m.id)`
    : sql``;
  const woken = new Set<string>();
  const mounts = await eachPage(FAN_OUT_PAGE, (after) => db.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id FROM volume_mounts m
      JOIN volumes v ON v.id = m.volume_id
      JOIN hosts h ON h.id = m.host_id
      -- Only a running sandbox's mount: one stopping, stopped or deleted is
      -- closed by that transition, which commits what it holds, and its next
      -- start mounts at head.
      JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
     WHERE ${where} AND m.id > ${after}
       AND m.unmounted_at IS NULL AND m.state = 'mounted'
       -- A node attachment has no device of its own to catch up: it shows its replica.
       AND m.share_effective IS DISTINCT FROM 'node'
       -- An exclusive mount is the head's one writer: it is never synced into.
       AND NOT m.exclusive
       AND v.sync_mode = 'drive' AND v.deleted_at IS NULL AND v.head_commit_id IS NOT NULL
       AND h.vol_v >= ${DRIVE_SYNC_MIN_VOL_V}
       AND COALESCE(m.sub_current_commit_id, m.mounted_commit_id) IS DISTINCT FROM v.head_commit_id
       AND m.last_commit_id IS DISTINCT FROM v.head_commit_id
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.sync' AND c.status = 'pending'
            AND c.payload->>'mountId' = m.id)
       ${inFlight}
     ORDER BY m.id LIMIT ${FAN_OUT_PAGE}
  `) as Promise<any[]>, async (rows) => {
    for (const r of rows) {
      await enqueueHostCommand({ hostId: r.host_id, sandboxId: r.sandbox_id, op: 'volume.sync', payload: { sandboxId: r.sandbox_id, mountId: r.id } });
      woken.add(r.host_id);
    }
  });
  const replicas = replicaWhere ? await staleReplicas(replicaWhere, async (rows) => {
    for (const r of rows) {
      await enqueueHostCommand({ hostId: r.host_id, sandboxId: null, op: 'volume.sync', payload: { replicaId: r.id, mountId: r.id, epoch: Number(r.epoch) } });
      woken.add(r.host_id);
    }
  }) : 0;
  for (const h of woken) wakeHost(h);
  return mounts + replicas;
}

/**
 * The open node replicas behind their drive volume's head that are sync
 * participants (P2: host at VOL_V_REPLICA_SYNC, org with volNodeShareXnode),
 * none with a sync already waiting, a page at a time to `on`. A replica
 * whose own commit is head is at head, as a mount is. Returns the count.
 */
async function staleReplicas(where: SQL, on: (rows: Array<{ id: string; host_id: string; epoch: number }>) => Promise<void>): Promise<number> {
  const orgs = await replicaOrgs(where, volNodeShareXnode);
  if (!orgs.length) return 0;
  return eachPage(FAN_OUT_PAGE, (after) => db.execute(sql`
    SELECT r.id, r.host_id, r.epoch FROM volume_node_replicas r
      JOIN volumes v ON v.id = r.volume_id
      JOIN hosts h ON h.id = r.host_id
     WHERE ${where} AND ${inOrgs(sql`r.org_id`, orgs)} AND r.id > ${after}
       AND r.closed_at IS NULL AND r.state = 'open'
       AND v.sync_mode = 'drive' AND v.deleted_at IS NULL AND v.head_commit_id IS NOT NULL
       AND h.vol_v >= ${VOL_V_REPLICA_SYNC}
       AND r.mounted_commit_id IS DISTINCT FROM v.head_commit_id
       AND r.last_commit_id IS DISTINCT FROM v.head_commit_id
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.host_id = r.host_id AND c.op = 'volume.sync' AND c.status = 'pending'
            AND c.payload->>'mountId' = r.id)
     ORDER BY r.id LIMIT ${FAN_OUT_PAGE}
  `) as Promise<any[]>, on);
}

/**
 * A merge moved head from `oldHead` to `newHead` and every job of the batch
 * wrote under one of `changed` (each a job's sub_path, never ''). The live
 * sub_path drive mounts that showed `oldHead` and whose subtree is none of
 * those, nor inside or around one, show `newHead` as well: nothing in their
 * subtree differs. Called in completeMerge's transaction, under the volume
 * lock, so no other head move interleaves; the position predicate is in the
 * UPDATE itself, so a host report racing it either landed first (and the
 * row no longer matches) or lands after (and clears the column). Returns the
 * mounts marked.
 *
 * A whole-volume job, or any other head move (a fast commit, a restore),
 * never calls this: every mount is behind then, as before.
 */
export async function markSubCurrent(tx: any, volumeId: string, oldHead: string, newHead: string, changed: string[]): Promise<number> {
  if (!changed.length || changed.some((p) => p === '')) return 0;
  const rows = await tx.execute(sql`
    SELECT id, sub_path FROM volume_mounts
     WHERE volume_id = ${volumeId} AND unmounted_at IS NULL AND sub_path <> '' AND pinned_commit_id IS NULL
       AND COALESCE(sub_current_commit_id, mounted_commit_id) = ${oldHead}
  `) as Array<{ id: string; sub_path: string }>;
  const ids = rows.filter((r) => !changed.some((c) => subPathsOverlap(r.sub_path, c))).map((r) => r.id);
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
export async function markTreeCurrent(volumeId: string, oldHead: string, newHead: string): Promise<number> {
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
    return await enqueueStale(sql`m.volume_id = ${volumeId}`, sql`r.volume_id = ${volumeId}`, true);
  } catch (e: any) {
    console.warn(`[vol] drive sync for ${volumeId}: ${e?.message ?? e}`);
    return 0;
  }
}

/** One mount, after a sync that stopped part way. Never throws. */
export async function scheduleMountSync(mountId: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.id = ${mountId}`, sql`r.id = ${mountId}`);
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
  return enqueueStale(sql`true`, sql`true`, true);
}
