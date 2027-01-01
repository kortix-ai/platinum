import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';
import { finalizeInterval, noteDeferredSettlement, noteWriteOff, type FinalizeResult } from './billingFinalize';

/** Publish the archive claim and its command together, on the caller's pool. */
export async function claimAndEnqueueSandboxArchive(
  database: any,
  args: { sandboxId: string; hostId: string; extraWhere?: SQL },
): Promise<string | null> {
  let settled: FinalizeResult | undefined;
  const commandId = await database.transaction(async (tx: any) => {
    settled = undefined; // a re-run transaction settles again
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
  if (commandId && commandId !== ROOT_VOLUME_ARCHIVED) wakeHost(args.hostId);
  return commandId;
}

/** What claimAndEnqueueSandboxArchive returns for a root-volume sandbox: archived at once, no host command. */
export const ROOT_VOLUME_ARCHIVED = 'root-volume-archived';
