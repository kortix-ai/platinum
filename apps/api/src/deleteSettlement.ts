// A sandbox DELETE's billing settlement, run after its answer (flags.delete_settle_after_answer,
// per org deleteSettleAfterAnswer; api/sandboxes.ts DELETE /:id).
//
// The settlement is the same work the route did before it answered: the one-batch accumulator
// settlement already in flight on the route's checkout behind its COMMIT, and the ordinary
// finalizer when that batch did not apply. Its interval ends at the sandbox's deleted_at, which the
// tombstone committed before the answer, so when it runs does not change what it bills. A failure is
// logged and left to the reconciler's close-out, exactly as before.
//
// A shutdown waits for the ones still running (server.ts gracefulShutdown, before the database
// pools close), as it waits for requests in flight: a deploy does not cut one off.
import type { deleteAuditTail } from './audit';
import type { deleteTerminalTail } from './billingDeleteTail';
import type { PipelinedTx } from './db/pipeline';

/**
 * DELETE's post-COMMIT tail with the audit row FIRST: the sandbox.delete audit INSERT, autocommitted
 * on its own as always, then the terminal settlement, its own BEGIN..COMMIT, so either can still fail
 * without erasing the other. Each reply is read as it lands (setCommitTailEach): `audit` finishes once
 * the audit row's answer is in, without waiting for the settlement queued behind it on the same
 * checkout, and `settled` says whether that settlement applied (else the route's fallback finalizer
 * runs, as before). The ordinary order (settlement, then audit) stays in the route for every other delete.
 */
export function deleteTailAuditFirst(
  tx: PipelinedTx, auditTail: ReturnType<typeof deleteAuditTail>, terminal: ReturnType<typeof deleteTerminalTail>,
): { settled: Promise<boolean>; audit: () => Promise<void> } {
  const [auditReply, ...replies] = tx.setCommitTailEach(auditTail.token, [auditTail.query, ...terminal.queries]);
  return {
    settled: Promise.all(replies).then((r) => terminal.finish(r)),
    audit: () => auditTail.finish(auditReply!.then((r) => [r])),
  };
}

const settling = new Set<Promise<unknown>>();

/** Run `work` (never throws) behind the DELETE's answer; a shutdown waits for it (drainDeleteSettlements). */
export function settleAfterAnswer(work: Promise<unknown>): void {
  const p = work.catch((e: any) => {
    console.error(`[billing] delete settlement after the answer failed: ${e?.message ?? e}`);
  });
  settling.add(p);
  void p.finally(() => settling.delete(p));
}

/** How many settlements are running after their answer in this process. */
export function deleteSettlementsRunning(): number {
  return settling.size;
}

/**
 * Wait (up to `timeoutMs`) for every settlement running after its answer in this process.
 * Returns how many were still running.
 */
export async function drainDeleteSettlements(timeoutMs: number): Promise<number> {
  if (!settling.size) return 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...settling]),
    new Promise((r) => { timer = setTimeout(r, Math.max(0, timeoutMs)); }),
  ]);
  clearTimeout(timer);
  return settling.size;
}
