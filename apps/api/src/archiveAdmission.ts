import { sql } from 'drizzle-orm';
import { hostCommands, sandboxes } from './db/schema';

/**
 * The most archive commands one org may have open (pending or in_progress)
 * before POST /v1/sandboxes/:id/archive answers 429.
 *
 * Prod 2026-09-22/23: one org archived ~17 s after every stop, 1,000-4,700 an
 * hour, against a fleet that drains ~17 an hour per host (each archive is a
 * ~2.5 GB tar+upload through a 2-slot gate). The claim cap
 * (hostCommandClaim.ts) keeps the backlog off the hosts, but ~2,400 sandboxes
 * then sat in 'archiving' answering /start with 409 for hours, and the pending
 * flood switched off every other archive path that counts open rows
 * (auto-archive, drain, the disk-pressure valve). Admission is the only place
 * the backlog can be refused rather than queued.
 *
 * Applies to the API route only. The reconciler's own archive sites
 * (auto-archive, drain, disk pressure) bound themselves and must not be
 * starved by a tenant's queue.
 */
export const ARCHIVE_OPEN_PER_ORG = 20;

/** Seconds a refused /archive is told to wait. The queue drains a few
 *  archives an hour per host, so an immediate retry only adds load. */
export const ARCHIVE_QUEUE_FULL_RETRY_AFTER_S = 60;

/**
 * Serialize archive admission for one org, then count what it has open.
 * The transaction-scoped lock makes count → state flip → enqueue one step per
 * org, so concurrent requests cannot all read 19 and all enqueue.
 */
export async function lockAndCountOpenArchives(tx: any, orgId: string): Promise<number> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'archive-admission:' + orgId}, 0))`);
  const [row] = await tx.execute(sql`
    SELECT COUNT(*)::int AS n
      FROM ${hostCommands} hc
      JOIN ${sandboxes} s ON s.id = hc.sandbox_id
     WHERE s.org_id = ${orgId}
       AND hc.op = 'sandbox.archive'
       AND hc.finished_at IS NULL
  `) as Array<{ n: number }>;
  return Number(row?.n ?? 0);
}

/** error_message on an archive /start or /resume cancelled. Must never match
 *  reconcileStuckArchive's '%cannot stat%' test, which reads as data lost. */
export const ARCHIVE_CANCELLED_BY_START = 'cancelled: sandbox started before any host picked up the archive';

/**
 * A CTE named `cancelled_archive` that cancels sandbox `id`'s archive if no
 * host has ever seen it, for the /start and /resume claim to build on:
 * `WITH <this> UPDATE sandboxes ... OR (state = 'archiving' AND EXISTS
 * (SELECT 1 FROM cancelled_archive))`. One statement, so the command and the
 * row move together or not at all.
 *
 * "Never seen" is pending, never picked, never attempted. attempts = 0
 * matters: the visibility reaper (hostCommandReaper.ts) puts an expired
 * in_progress row back to pending with picked_at cleared while the host may
 * still be running it. Any open archive on the sandbox that a host has seen
 * blocks the cancel, and the caller keeps answering 409.
 *
 * Races: the host claim locks the row FOR UPDATE SKIP LOCKED and flips it to
 * in_progress. If it wins, this UPDATE rechecks status on the locked row, finds
 * it picked, and cancels nothing. If this wins, the claim skips the row and
 * finds it finished. 'cancelled' is terminal (TERMINAL_STATUS_SQL), so a row
 * left in 'archiving' by a lost race is converged to 'stopped' by
 * reconcileStuckArchive.
 */
export function cancelQueuedArchiveCte(id: string) {
  return sql`cancelled_archive AS (
    UPDATE ${hostCommands} hc
       SET status = 'cancelled', finished_at = NOW(),
           error_message = ${ARCHIVE_CANCELLED_BY_START}
     WHERE hc.sandbox_id = ${id}
       AND hc.op = 'sandbox.archive'
       AND hc.status = 'pending' AND hc.picked_at IS NULL
       AND hc.attempts = 0 AND hc.finished_at IS NULL
       AND EXISTS (SELECT 1 FROM ${sandboxes} s
                    WHERE s.id = ${id} AND s.state = 'archiving' AND s.deleted_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM ${hostCommands} seen
                        WHERE seen.sandbox_id = ${id}
                          AND seen.op = 'sandbox.archive'
                          AND seen.finished_at IS NULL
                          AND NOT (seen.status = 'pending' AND seen.picked_at IS NULL
                                   AND seen.attempts = 0))
    RETURNING hc.id
  )`;
}
