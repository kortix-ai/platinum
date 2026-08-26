import { and, eq, inArray, isNull, type SQL } from 'drizzle-orm';
import { sandboxes } from './db/schema';
import { enqueueHostCommand } from './hostCommandPolicy';
import { wakeHost } from './commandWake';

type StopState = 'running' | 'starting';

/**
 * Atomically claim a sandbox lifecycle row and publish its stop command.
 *
 * `database` is explicit so request paths use the request pool while the
 * reconciler keeps its reserved control pool. `extraWhere` lets background
 * policies re-check their eligibility inside the winning UPDATE instead of
 * acting on a stale candidate SELECT.
 */
export async function claimAndEnqueueSandboxStop(
  database: any,
  args: {
    sandboxId: string;
    hostId: string;
    fromStates?: StopState[];
    extraWhere?: SQL;
  },
): Promise<string | null> {
  const commandId = await database.transaction(async (tx: any) => {
    const conditions: SQL[] = [
      eq(sandboxes.id, args.sandboxId),
      inArray(sandboxes.state, args.fromStates ?? ['running']),
      isNull(sandboxes.deletedAt),
    ];
    if (args.extraWhere) conditions.push(args.extraWhere);
    const claimed = await tx.update(sandboxes)
      .set({ state: 'stopping' })
      .where(and(...conditions))
      .returning({ id: sandboxes.id });
    if (!claimed.length) return null;
    return enqueueHostCommand({
      hostId: args.hostId,
      sandboxId: args.sandboxId,
      op: 'sandbox.stop',
      payload: { sandboxId: args.sandboxId },
    }, tx);
  });
  if (commandId) wakeHost(args.hostId);
  return commandId;
}
