/**
 * The cache behind GET /v1/volumes/limits used_stored_bytes: one read per org
 * every TTL, shared by everyone asking at once (single flight).
 *
 * A failed read (prod 2026-11-13: Kortix's exact org-wide growth scan, frozen
 * sweep, past the 30 s statement timeout: GET /v1/volumes/limits 503 at 35 s,
 * 22:26 and 22:29) is not asked again for FAIL_BACKOFF_MS while a last good
 * answer exists, and that answer is served instead of the error. The number is
 * a display figure between sweeps; the budget a write must fit is checked live
 * (assertStoredBudget). Without a last good answer a failure still fails, so
 * nothing invents a number, but inside the backoff it fails at once with the
 * same error instead of running the read again: prod 2026-11-14 01:47-01:50,
 * right after a deploy emptied the cache, Kortix had no last good figure and
 * every poll still ran the 35 s exact read to the statement timeout.
 *
 * Past the TTL, a caller with a last good answer gets it at once and the read
 * runs behind it (stale-while-revalidate): the next caller sees the new figure.
 * Callers used to wait on the read itself, and an org polling just past the
 * TTL waited on every poll. The read is the bounded one (vol/service.ts
 * orgStoredBound) until a sweep or a delete since its snapshot sends it to the
 * exact org-wide sum: prod 2026-11-19 20:40-23:40, org ...ETZ3FV polling every
 * ~3 min, 16 of 63 GET /v1/volumes/limits over 1 s, up to 7.4 s, and ...SXKPT
 * 6 of 17, while the busiest org's 345 polls (cache hits) and every anonymous
 * one stayed under 0.75 s. Only an org's first ask (no last good answer)
 * waits now. The figure shown lags by at most one TTL plus one read.
 */
export const LIMITS_STORED_TTL_MS = 120_000;
export const LIMITS_FAIL_BACKOFF_MS = 10 * 60_000;
const MAX_ORGS = 10_000;

export function storedBytesCache(read: (orgId: string) => Promise<number>, now: () => number = Date.now) {
  const inFlight = new Map<string, { at: number; bytes: Promise<number>; done: boolean }>();
  const lastGood = new Map<string, number>();
  const failedAt = new Map<string, number>();
  const failure = new Map<string, unknown>();
  return (orgId: string): Promise<number> => {
    const t = now();
    const hit = inFlight.get(orgId);
    const last = lastGood.get(orgId);
    // A read still running answers its callers only when there is nothing older to give them.
    if (hit && t - hit.at < LIMITS_STORED_TTL_MS) return hit.done || last === undefined ? hit.bytes : Promise.resolve(last);
    const failed = failedAt.get(orgId);
    if (failed !== undefined && t - failed < LIMITS_FAIL_BACKOFF_MS) {
      return last !== undefined ? Promise.resolve(last) : Promise.reject(failure.get(orgId));
    }
    for (const m of [inFlight, lastGood, failedAt, failure]) if (m.size >= MAX_ORGS) m.clear();
    const bytes = read(orgId);
    const entry = { at: t, bytes, done: false };
    inFlight.set(orgId, entry);
    bytes.then(
      (b) => { entry.done = true; lastGood.set(orgId, b); failedAt.delete(orgId); failure.delete(orgId); },
      (e) => { entry.done = true; if (inFlight.get(orgId)?.bytes === bytes) inFlight.delete(orgId); failedAt.set(orgId, now()); failure.set(orgId, e); },
    );
    // With a last good answer, nobody waits on the read: it refreshes the figure for the next caller.
    return last === undefined ? bytes : Promise.resolve(last);
  };
}
