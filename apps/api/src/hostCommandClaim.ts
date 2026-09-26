import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands } from './db/schema';

/**
 * The most S3 offloads (sandbox.archive + sandbox.backup, together) a host
 * holds at once. Anything past this stays 'pending' here and is handed out as
 * the host finishes the ones it has.
 *
 * WHY THE CLAIM HAS TO CAP IT. The host runs 2 offloads at a time
 * (archiveGate, buildio.go) but starts each one's deadline the moment the
 * command arrives (offloadUploadDeadline, offload_deadline.go), because the
 * reaper's clock starts at picked_at. Every offload the host holds beyond its
 * two slots spends that deadline waiting for a slot. Prod 2026-09-22, node-6:
 * one org archiving right after every stop pushed ~80 archives onto each host.
 * The host drained ~1 a minute, so the tail waited 50 min for a slot, finished
 * its tar, found no time left to upload inside the 3180 s window and threw the
 * work away. A pending row carries no deadline, so the queue belongs here, not
 * on the host.
 *
 * ONE BUDGET, because archives and backups share the same gate: capping only
 * archives still let a backup arrive behind 4 archives and wait out its own
 * deadline. 4 = twice the gate: the next offload is already on the host when
 * a slot frees, and one never waits behind more than one other for a slot.
 *
 * BACKUPS FIRST, but never all of it. A pending backup stops counting as live
 * once its visibility window passes (LIVE_BACKUP_CMDS, hostCommandPolicy.ts),
 * so a backup held behind archives gets a duplicate enqueued for the same
 * sandbox. Strict backups-first would instead starve archives on a host whose
 * budget backups keep full, so while archives are queued and none is held, one
 * slot is kept for an archive. Backups are also capped at enqueue
 * (BACKUP_INFLIGHT_PER_HOST = 2, reconciler.ts claimDueBackups), so in
 * practice at least half the budget is always open to archives.
 */
export const OFFLOAD_CLAIM_INFLIGHT_PER_HOST = 4;

/** Hand `hostId` up to `max` of its runnable commands, oldest first, and mark
 *  them in_progress. The ONLY thing that gives a command to a host; the poll
 *  route decides only when it runs. */
export async function claimHostCommands(hostId: string, max: number): Promise<any[]> {
  return await db.execute(sql`
    WITH held AS (
      -- Offloads the host already has. An unacked row older than 3 s is not
      -- held: the poll below redelivers it, so it competes for a slot instead.
      SELECT COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE op = 'sandbox.archive')::int AS archives
        FROM ${hostCommands}
       WHERE host_id = ${hostId} AND op IN ('sandbox.archive', 'sandbox.backup')
         AND status = 'in_progress' AND finished_at IS NULL
         AND (acked_at IS NOT NULL OR picked_at >= now() - interval '3 seconds')
    ), runnable AS (
      SELECT hc.id, hc.op, hc.created_at FROM ${hostCommands} hc
       WHERE hc.host_id = ${hostId} AND hc.finished_at IS NULL AND (
         hc.status = 'pending'
         OR (hc.status = 'in_progress' AND hc.acked_at IS NULL
             AND hc.picked_at < now() - interval '3 seconds')
       )
       -- A delete is a terminal fence for one sandbox, not just another
       -- host-wide queue item.  It must wait for earlier work on that
       -- sandbox; conversely, work queued after it must wait for the delete.
       -- Without this, a poll could hand a live backup and sandbox.delete to
       -- two goroutines at once.  The host guard then has to refuse the
       -- delete (correctly), but immediate retries only race the same backup.
       AND (hc.sandbox_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM ${hostCommands} barrier
          WHERE barrier.host_id = hc.host_id
            AND barrier.sandbox_id = hc.sandbox_id
            AND barrier.finished_at IS NULL
            AND (barrier.created_at, barrier.id) < (hc.created_at, hc.id)
            AND (
              hc.op = 'sandbox.delete'
              OR barrier.op = 'sandbox.delete'
            )
       ))
    ), budget AS (
      SELECT GREATEST(0, ${OFFLOAD_CLAIM_INFLIGHT_PER_HOST} - total) AS free,
             -- One slot kept for an archive: some are queued and none is held.
             CASE WHEN archives = 0
                   AND EXISTS (SELECT 1 FROM runnable WHERE op = 'sandbox.archive')
                  THEN 1 ELSE 0 END AS archive_reserve
        FROM held
    ), backup_next AS (
      -- Chosen from RUNNABLE rows only (here and below): one fenced behind a
      -- delete must not take a slot, or it starves the ones that could run.
      SELECT id FROM runnable
       WHERE op = 'sandbox.backup'
       ORDER BY created_at ASC, id ASC
       LIMIT (SELECT GREATEST(0, free - archive_reserve) FROM budget)
    ), archive_next AS (
      SELECT id FROM runnable
       WHERE op = 'sandbox.archive'
       ORDER BY created_at ASC, id ASC
       LIMIT (SELECT GREATEST(0, free - (SELECT COUNT(*) FROM backup_next)) FROM budget)
    ), picked AS (
      SELECT hc.id FROM ${hostCommands} hc
       WHERE hc.id IN (SELECT id FROM runnable)
         AND (hc.op NOT IN ('sandbox.archive', 'sandbox.backup')
              OR hc.id IN (SELECT id FROM backup_next)
              OR hc.id IN (SELECT id FROM archive_next))
         -- Restated on the row itself: runnable is read from the snapshot, and
         -- only these predicates are rechecked once the row lock is taken, so
         -- they are what stop a row a concurrent poll just claimed going twice.
         AND hc.finished_at IS NULL AND (
           hc.status = 'pending'
           OR (hc.status = 'in_progress' AND hc.acked_at IS NULL
               AND hc.picked_at < now() - interval '3 seconds')
         )
       -- Archives last: when max cuts the batch, a queued archive must not
       -- push out the backup the budget chose ahead of it.
       ORDER BY (hc.op = 'sandbox.archive') ASC, hc.created_at ASC
       LIMIT ${max}
       FOR UPDATE SKIP LOCKED
    )
    UPDATE ${hostCommands}
       SET status = 'in_progress', picked_at = now()
     WHERE id IN (SELECT id FROM picked)
     RETURNING *
  `) as any[];
}
