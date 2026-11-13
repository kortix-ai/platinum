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
 * nothing invents a number.
 */
export const LIMITS_STORED_TTL_MS = 120_000;
export const LIMITS_FAIL_BACKOFF_MS = 10 * 60_000;
const MAX_ORGS = 10_000;

export function storedBytesCache(read: (orgId: string) => Promise<number>, now: () => number = Date.now) {
  const inFlight = new Map<string, { at: number; bytes: Promise<number> }>();
  const lastGood = new Map<string, number>();
  const failedAt = new Map<string, number>();
  return (orgId: string): Promise<number> => {
    const t = now();
    const hit = inFlight.get(orgId);
    if (hit && t - hit.at < LIMITS_STORED_TTL_MS) return hit.bytes;
    const last = lastGood.get(orgId);
    const failed = failedAt.get(orgId);
    if (last !== undefined && failed !== undefined && t - failed < LIMITS_FAIL_BACKOFF_MS) return Promise.resolve(last);
    for (const m of [inFlight, lastGood, failedAt]) if (m.size >= MAX_ORGS) m.clear();
    const bytes = read(orgId);
    inFlight.set(orgId, { at: t, bytes });
    bytes.then(
      (b) => { lastGood.set(orgId, b); failedAt.delete(orgId); },
      () => { if (inFlight.get(orgId)?.bytes === bytes) inFlight.delete(orgId); failedAt.set(orgId, now()); },
    );
    return last === undefined ? bytes : bytes.catch(() => last);
  };
}
