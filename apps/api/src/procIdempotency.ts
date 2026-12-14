// The opt-in Idempotency-Key on POST /v1/sandboxes/:id/processes.
//
// A process start is not repeatable: a second start of the same command is a
// second run of it. A client that lost the answer to a start (a timeout, a
// dropped connection) cannot tell whether the process runs, so a plain retry
// can run it twice. With a key, the start is claimed in
// sandbox_process_idempotency_keys BEFORE the guest is asked, and:
//
// - the same key and body again is answered the original handle (replayed);
// - the same key with another body is refused (422), as on sandbox create;
// - the same key while the first start has no recorded answer (still in
//   flight, or its outcome was lost with the control plane's answer) is 409
//   idempotency_in_progress: never a second process. The caller decides.
//
// A start the guest refused outright (the fork failed) never ran: its claim is
// released, so a retry may start it.

import { and, eq, sql } from 'drizzle-orm';
import { db } from './db/client';
import { sandboxProcessIdempotencyKeys as keys } from './db/schema';

export type ProcClaim =
  | { kind: 'fresh' }
  | { kind: 'replay'; handle: string; pid: number | null; pty: boolean }
  | { kind: 'mismatch' }
  | { kind: 'pending' };

const where = (sandboxId: string, actorKey: string, key: string) =>
  and(eq(keys.sandboxId, sandboxId), eq(keys.actorKey, actorKey), eq(keys.key, key));

/** Claim the key for this start, or say what an earlier start with it left. */
export async function claimProcKey(sandboxId: string, actorKey: string, key: string, requestHash: string): Promise<ProcClaim> {
  const won = await db.insert(keys).values({ sandboxId, actorKey, key, requestHash })
    .onConflictDoNothing().returning({ key: keys.key });
  if (won.length) return { kind: 'fresh' };
  const [row] = await db.select().from(keys).where(where(sandboxId, actorKey, key)).limit(1);
  // Swept between the insert and this read: the next try claims it afresh.
  if (!row) return { kind: 'pending' };
  if (row.requestHash !== requestHash) return { kind: 'mismatch' };
  if (row.handle == null) return { kind: 'pending' };
  return { kind: 'replay', handle: row.handle, pid: row.pid ?? null, pty: row.pty };
}

/** The start was answered: later tries with the key get this handle. */
export async function recordProcStart(sandboxId: string, actorKey: string, key: string, r: { handle: string; pid: number | null; pty: boolean }): Promise<void> {
  await db.update(keys).set({ handle: r.handle, pid: r.pid, pty: r.pty }).where(where(sandboxId, actorKey, key));
}

/** The guest refused the start outright (it never ran): the key may start it again. */
export async function releaseProcKey(sandboxId: string, actorKey: string, key: string): Promise<void> {
  await db.delete(keys).where(and(where(sandboxId, actorKey, key), sql`${keys.handle} IS NULL`));
}
