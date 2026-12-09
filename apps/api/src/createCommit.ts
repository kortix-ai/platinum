// WHETHER A CREATE HAS SENT ANYTHING THAT CAN KEEP IT.
//
// A create that fails on a dropped database connection answers 503
// `unavailable` (apiOnError.ts). Whether sending it again is safe depends on
// which side of its COMMIT the drop fell: before COMMIT was sent, the server
// rolled the transaction back and nothing of the create exists; once COMMIT is
// on the wire (or a write that commits by itself was sent), the create may exist
// and only its answer was lost. The SDKs re-send a create's 503 only when the
// answer says so (`retryable: true`, `Should-Retry: true`): an unmarked one can
// be that lost acknowledgement, and a re-send would make a second sandbox.
//
// A create route that knows where its point of no return is tracks it here; the
// error handler marks a database failure that came before it retryable. A route
// that does not track answers as before (unmarked).
//
//   POST /v1/sandboxes   the sandbox row is written only in the spawn transaction
//                        (api/sandboxes.ts spawnBody): sent once that
//                        transaction's body returned or its COMMIT was
//                        dispatched, or once a warm-pool claim was sent.
//   POST /v1/browsers    sent once the browser row's INSERT or a warm-pool claim
//                        was sent (browsers/service.ts createBrowser).

const KEY = 'createCommit';

/** A create's point of no return: `sent` once anything that can keep it went out. */
export interface CreateCommit { sent: boolean }

/** Tracks a create on this request; the route sets `sent` at its point of no return. */
export function trackCreateCommit(c: { set: (k: string, v: unknown) => void }): CreateCommit {
  const commit: CreateCommit = { sent: false };
  c.set(KEY, commit);
  return commit;
}

/** Whether this request is a tracked create that has sent nothing that can keep it. */
export function createNotSent(c: unknown): boolean {
  try {
    const commit = (c as { get?: (k: string) => unknown })?.get?.(KEY) as CreateCommit | undefined;
    return !!commit && commit.sent === false;
  } catch {
    return false;
  }
}
