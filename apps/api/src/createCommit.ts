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
//                        dispatched, once a warm-pool claim was sent, once a
//                        `root_volume: true` volume is being made, and once the
//                        create is forwarded to another region.
//   POST /v1/browsers    sent once the browser row's INSERT or a warm-pool claim
//                        was sent (browsers/service.ts createBrowser), or the
//                        create is forwarded to another region.
// Tracking starts before authentication (server.ts), so a database failure in
// auth or an admission gate is covered too. Only an error from the Postgres
// client itself is marked (dbErrors.ts isPostgresClientFailure): a generic socket
// reset can be another service's (a forward's fetch), not the database's.

const KEY = 'createCommit';

/** A create's point of no return: `sent` once anything that can keep it went out. */
export interface CreateCommit { sent: boolean }

/** Tracks a create on this request (or returns the tracking the middleware started); the route sets
 *  `sent` at its point of no return. */
export function trackCreateCommit(c: { set: (k: string, v: unknown) => void; get?: (k: string) => unknown }): CreateCommit {
  const have = (() => { try { return c.get?.(KEY) as CreateCommit | undefined; } catch { return undefined; } })();
  if (have) return have;
  const commit: CreateCommit = { sent: false };
  c.set(KEY, commit);
  return commit;
}

/** A tracked create sends itself somewhere else (forwardCreateToRegion): that region may make it, and
 *  a failure on the way back says nothing of whether it did. No-op on an untracked request. */
export function markCreateSent(c: unknown): void {
  try {
    const commit = (c as { get?: (k: string) => unknown })?.get?.(KEY) as CreateCommit | undefined;
    if (commit) commit.sent = true;
  } catch { /* not a Hono context: nothing tracked */ }
}

const TRACKED = /^\/v1\/(?:sandboxes|browsers)\/?$/;

/** Mounted on /v1/* before authMiddleware (server.ts): POST /v1/sandboxes and POST /v1/browsers are
 *  tracked from the first middleware that can reach the database, so a failure in auth or an
 *  admission gate, before the create made anything, answers retryable too. */
export const trackCreatesFromTheStart = async (c: any, next: () => Promise<void>) => {
  if (c.req.method === 'POST' && TRACKED.test(c.req.path)) trackCreateCommit(c);
  await next();
};

/** Whether this request is a tracked create that has sent nothing that can keep it. */
export function createNotSent(c: unknown): boolean {
  try {
    const commit = (c as { get?: (k: string) => unknown })?.get?.(KEY) as CreateCommit | undefined;
    return !!commit && commit.sent === false;
  } catch {
    return false;
  }
}
