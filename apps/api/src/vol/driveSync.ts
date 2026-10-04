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
// sync runs queues the next. The reapers call reconcileDriveSync every minute
// as the backstop for a missed trigger (a head moved by another control
// plane, a failed sync, a host that just came back).

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { enqueueHostCommand } from '../hostCommandPolicy';
import { wakeHost } from '../commandWake';

/** Hosts from this vol_v on run volume.sync. */
export const DRIVE_SYNC_MIN_VOL_V = 3;

async function enqueueStale(where: ReturnType<typeof sql>): Promise<number> {
  const rows = await db.execute(sql`
    SELECT m.id, m.sandbox_id, m.host_id FROM volume_mounts m
      JOIN volumes v ON v.id = m.volume_id
      JOIN hosts h ON h.id = m.host_id
      -- Only a running sandbox's mount: one stopping, stopped or deleted is
      -- closed by that transition, which commits what it holds, and its next
      -- start mounts at head.
      JOIN sandboxes s ON s.id = m.sandbox_id AND s.deleted_at IS NULL AND s.state = 'running'
     WHERE ${where}
       AND m.unmounted_at IS NULL AND m.state = 'mounted'
       AND v.sync_mode = 'drive' AND v.deleted_at IS NULL AND v.head_commit_id IS NOT NULL
       AND h.vol_v >= ${DRIVE_SYNC_MIN_VOL_V}
       AND m.mounted_commit_id IS DISTINCT FROM v.head_commit_id
       AND m.last_commit_id IS DISTINCT FROM v.head_commit_id
       AND NOT EXISTS (
         SELECT 1 FROM host_commands c
          WHERE c.sandbox_id = m.sandbox_id AND c.op = 'volume.sync' AND c.status = 'pending'
            AND c.payload->>'mountId' = m.id)
     LIMIT 500
  `) as any[];
  const woken = new Set<string>();
  for (const r of rows) {
    await enqueueHostCommand({ hostId: r.host_id, sandboxId: r.sandbox_id, op: 'volume.sync', payload: { sandboxId: r.sandbox_id, mountId: r.id } });
    woken.add(r.host_id);
  }
  for (const h of woken) wakeHost(h);
  return rows.length;
}

/** After a head move. Never throws: the minute reconcile covers a failure. */
export async function scheduleDriveSync(volumeId: string): Promise<number> {
  try {
    return await enqueueStale(sql`m.volume_id = ${volumeId}`);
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
  return enqueueStale(sql`true`);
}
