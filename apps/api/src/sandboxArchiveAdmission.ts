import { and, eq, isNull, sql, type SQL } from 'drizzle-orm';
import { sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';

/** Publish the archive claim and its command together, on the caller's pool. */
export async function claimAndEnqueueSandboxArchive(
  database: any,
  args: { sandboxId: string; hostId: string; extraWhere?: SQL },
): Promise<string | null> {
  const commandId = await database.transaction(async (tx: any) => {
    // A committed archiving row without its new command lets the reconciler
    // apply a PREVIOUS archive's success. Production 2026-09-27 then resumed
    // the old tarball while this archive was still uploading the current stop.
    const claimed = await tx.update(sandboxes).set({
      state: 'archiving', lifecycleClaimedAt: sql`NOW()`,
    }).where(and(
      eq(sandboxes.id, args.sandboxId), eq(sandboxes.hostId, args.hostId),
      eq(sandboxes.state, 'stopped'), isNull(sandboxes.deletedAt), args.extraWhere,
    )).returning({ id: sandboxes.id });
    if (!claimed.length) return null;
    // Keep the size-aware upload deadline and runtime payload from the shared
    // enqueue path. An INSERT failure rolls back the claim as well.
    return enqueueHostCommand({
      hostId: args.hostId, sandboxId: args.sandboxId, op: 'sandbox.archive',
      payload: { sandboxId: args.sandboxId },
    }, tx);
  });
  if (commandId) wakeHost(args.hostId);
  return commandId;
}
