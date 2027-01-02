import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { hostCommands, sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { finalizeInterval, noteDeferredSettlement, noteWriteOff, type FinalizeResult } from './billingFinalize';

/**
 * The most archives one organization may have open before POST /:id/archive
 * refuses the next. A host is handed a few at a time (hostCommandClaim.ts), so
 * what an org queues past that only waits: its sandboxes sit in 'archiving',
 * and the sweeps that archive in the background count them and hold back.
 * Prod 2026-09-22: one org archived after every stop, 1,000-4,700 an hour, and
 * ~2,400 of its sandboxes waited for hours. Prod 2026-12-26 to 2027-01-02: no
 * org had more than 3 open at once, and half of the archives took under 0.5 s.
 */
export const ARCHIVE_OPEN_PER_ORG = 20;

/**
 * Seconds a refused caller is told to wait. Short, because places free up within
 * seconds, and because the SDKs wait for Retry-After only inside the request's
 * own timeout (60 s by default): told 60, they give up without asking again.
 */
export const ARCHIVE_RETRY_AFTER_S = 5;

/** What claimAndEnqueueSandboxArchive returns when `orgLimit` refused: nothing was written. */
export const ARCHIVE_QUEUE_FULL = 'archive-queue-full';

/** Publish the archive claim and its command together, on the caller's pool.
 *  `orgLimit`: refuse with ARCHIVE_QUEUE_FULL once the org has that many archives open. The reconciler's own
 *  sweeps pass none: they bound themselves per host. */
export async function claimAndEnqueueSandboxArchive(
  database: any,
  args: { sandboxId: string; hostId: string; extraWhere?: SQL; orgLimit?: number },
): Promise<string | null> {
  let settled: FinalizeResult | undefined;
  const commandId = await database.transaction(async (tx: any) => {
    settled = undefined; // a re-run transaction settles again
    if (args.orgLimit !== undefined && await orgArchivesFull(tx, args.sandboxId, args.orgLimit)) return ARCHIVE_QUEUE_FULL;
    // A committed archiving row without its new command lets the reconciler
    // apply a PREVIOUS archive's success. Production 2026-09-27 then resumed
    // the old tarball while this archive was still uploading the current stop.
    const claimed = await tx.update(sandboxes).set({
      state: 'archiving', lifecycleClaimedAt: sql`NOW()`,
    }).where(and(
      eq(sandboxes.id, args.sandboxId), eq(sandboxes.hostId, args.hostId),
      eq(sandboxes.state, 'stopped'), isNull(sandboxes.deletedAt), args.extraWhere,
    )).returning({
      id: sandboxes.id, orgId: sandboxes.orgId, createdBy: sandboxes.createdBy,
      cpu: sandboxes.cpu, ramMb: sandboxes.ramMb, diskGb: sandboxes.diskGb,
      claimedAt: sandboxes.lifecycleClaimedAt,
    });
    if (!claimed.length) return null;
    // The sampler skips 'archiving', and the first archived settlement is
    // floored at billable_since (stamped on 'archived'), so the stopped storage
    // accrued since the last sample (up to one cycle) is settled here, in the
    // claim's transaction, or never. The storage segment stays open: the first
    // archived settlement closes it and opens the archived-price one. Under a
    // SAVEPOINT: a billing failure must not block the archive.
    const c = claimed[0];
    try {
      const flush = await finalizeInterval({
        spec: { sandboxId: c.id, orgId: c.orgId, userId: c.createdBy ?? null,
                cpu: c.cpu, ramMb: c.ramMb, diskGb: c.diskGb },
        endAt: c.claimedAt ?? new Date(),
        computeUntil: false,
        terminal: false,
        archive: true,
        tx,
      });
      settled = flush;
      if (flush.deferred) noteDeferredSettlement(c.id, 'archive');
    } catch (e: any) {
      console.error(`[billing] archive flush FAILED for ${c.id} — storage tail unbilled: ${e?.message ?? e}`);
    }
    // A sandbox whose root disk is a volume keeps nothing on its host once
    // stopped: there is nothing to upload, and archived is only a state.
    const [root] = await tx.execute(sql`
      SELECT 1 FROM volume_mounts WHERE sandbox_id = ${args.sandboxId} AND mount_path = '/' AND unmounted_at IS NULL LIMIT 1
    `) as any[];
    if (root) {
      await tx.update(sandboxes).set({ state: 'archived', lifecycleClaimedAt: null, archivedAt: new Date() }).where(eq(sandboxes.id, args.sandboxId));
      return ROOT_VOLUME_ARCHIVED;
    }
    // Keep the size-aware upload deadline and runtime payload from the shared
    // enqueue path. An INSERT failure rolls back the claim as well.
    return enqueueHostCommand({
      hostId: args.hostId, sandboxId: args.sandboxId, op: 'sandbox.archive',
      payload: { sandboxId: args.sandboxId },
    }, tx);
  });
  noteWriteOff(settled);
  if (commandId && commandId !== ROOT_VOLUME_ARCHIVED && commandId !== ARCHIVE_QUEUE_FULL) wakeHost(args.hostId);
  return commandId;
}

/** What claimAndEnqueueSandboxArchive returns for a root-volume sandbox: archived at once, no host command. */
export const ROOT_VOLUME_ARCHIVED = 'root-volume-archived';

/** Whether the sandbox's org has `limit` archives open. One at a time per org until the transaction ends, so that
 *  requests at once cannot pass it together. Never for a root-volume sandbox: its archive queues nothing. */
async function orgArchivesFull(tx: any, sandboxId: string, limit: number): Promise<boolean> {
  const [org] = await tx.execute(sql`
    SELECT s.org_id FROM ${sandboxes} s WHERE s.id = ${sandboxId}
       AND NOT EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.mount_path = '/' AND m.unmounted_at IS NULL)
  `) as any[];
  if (!org) return false;
  const full = async () => Number(((await tx.execute(sql`
    SELECT count(*)::int AS n FROM ${hostCommands} hc JOIN ${sandboxes} s ON s.id = hc.sandbox_id
     WHERE hc.op = 'sandbox.archive' AND hc.finished_at IS NULL AND s.org_id = ${org.org_id}
  `)) as any[])[0].n) >= limit;
  // Asked before the lock too: an org past its limit is refused without waiting in a line of its own requests.
  if (await full()) return true;
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`org-archives:${org.org_id}`}, 0))`);
  return full();
}

/** Whether cancelQueuedSandboxArchive would take the archive back now. Writes nothing: a start that is going to be
 *  refused (credit, a limit) must leave the archive in its place. */
export async function sandboxArchiveQueued(database: any, sandboxId: string): Promise<boolean> {
  const open = await database.execute(sql`
    SELECT status = 'pending' AND picked_at IS NULL AND attempts = 0 AS waiting FROM ${hostCommands}
     WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.archive' AND finished_at IS NULL
  `) as any[];
  return open.length === 1 && open[0].waiting === true;
}

/**
 * Take back an archive that no host has been handed yet, for a start: the sandbox is 'stopped' again, with its
 * files where they were. False when a host has it, or had it: that host may be removing those files.
 *
 * Only a command never picked (attempts = 0: the visibility reaper puts a picked one back to 'pending' too). The
 * host's claim locks the command row and this skips a locked one, so exactly one of the two gets it. Command and
 * state move together: reconcileStuckArchive settles an 'archiving' row by its last archive command, and a
 * completion applies only to the state its command claimed.
 */
export async function cancelQueuedSandboxArchive(database: any, sandboxId: string): Promise<boolean> {
  return database.transaction(async (tx: any) => {
    const [row] = await tx.execute(sql`
      SELECT id FROM ${sandboxes} WHERE id = ${sandboxId} AND state = 'archiving' AND deleted_at IS NULL FOR UPDATE
    `) as any[];
    if (!row) return false;
    const open = await tx.execute(sql`
      SELECT id FROM ${hostCommands} WHERE sandbox_id = ${sandboxId} AND op = 'sandbox.archive' AND finished_at IS NULL
    `) as any[];
    if (open.length !== 1) return false;
    const taken = await tx.execute(sql`
      UPDATE ${hostCommands} SET status = 'cancelled', finished_at = NOW(),
             error_message = 'cancelled: the sandbox was started before a host took the archive'
       WHERE id = (SELECT id FROM ${hostCommands}
                    WHERE id = ${open[0].id} AND status = 'pending' AND picked_at IS NULL AND attempts = 0
                      FOR UPDATE SKIP LOCKED)
       RETURNING id
    `) as any[];
    if (!taken.length) return false;
    await tx.update(sandboxes).set({ state: 'stopped' }).where(eq(sandboxes.id, sandboxId));
    return true;
  });
}

/**
 * Queue an archive again that a start took back before its control plane died: the claim is older than `graceMs` and
 * nothing was queued since. Its archive is the one cancelled in the claim's own transaction, so both carry the same
 * time. Once a move has begun (sandbox.fetch_snap), or for any other start: false, and nothing is written.
 */
export async function requeueAbandonedArchive(database: any, sandboxId: string, graceMs: number): Promise<boolean> {
  return database.transaction(async (tx: any) => {
    const [row] = await tx.execute(sql`
      UPDATE ${sandboxes} s SET state = 'stopped'
       WHERE s.id = ${sandboxId} AND s.state = 'starting' AND s.deleted_at IS NULL
         AND s.lifecycle_claimed_at < NOW() - (${graceMs} || ' milliseconds')::INTERVAL
         AND EXISTS (SELECT 1 FROM ${hostCommands} a WHERE a.sandbox_id = s.id AND a.op = 'sandbox.archive'
                        AND a.status = 'cancelled' AND a.finished_at = s.lifecycle_claimed_at)
         AND NOT EXISTS (SELECT 1 FROM ${hostCommands} n WHERE n.sandbox_id = s.id AND n.created_at >= s.lifecycle_claimed_at)
       RETURNING s.host_id
    `) as any[];
    if (row?.host_id) await claimAndEnqueueSandboxArchive(tx, { sandboxId, hostId: row.host_id });
    return !!row;
  });
}
