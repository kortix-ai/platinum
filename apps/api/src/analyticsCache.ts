/**
 * TTL cache + single-flight for read-only analytics endpoints.
 *
 * WHY THIS EXISTS — measured on prod 2026-08-08. `billing_events` is 999 MB of a
 * 1381 MB database, and two admin endpoints aggregate it on the read path:
 * `/admin/profitability.json` ran four full-window aggregations per request with a
 * 720-hour default (effectively the whole table, four times), and
 * `/admin/billing.json?hours=24` was polled every 30 s by an open admin tab.
 * Cumulatively `billing_ts_idx` had served 4,449,777,570 tuples across 12,438
 * scans — ~358k rows per scan, roughly 13% of the table each time.
 *
 * Those counters are cumulative and cannot be attributed to a moment, so this is
 * NOT offered as the cause of any particular incident — only as evidence that
 * the read path was doing far more work than the product needed. That is worth
 * removing on its own terms.
 *
 * Two distinct problems, and a plain cache only fixes one:
 *
 *   1. REPEAT COST. The same expensive aggregate recomputed every poll interval,
 *      even though nothing a finance dashboard shows changes second to second.
 *      A TTL fixes this.
 *   2. CONCURRENT COST. N admin tabs (or one tab plus a retry after a slow
 *      response) issue N simultaneous copies of the SAME aggregate, and a cache
 *      does not help because none of them has finished to populate it yet. That
 *      is the dogpile, and it is exactly what a saturated database does NOT need.
 *      Single-flight fixes this: concurrent callers for one key share one promise.
 *
 * Deliberately NOT a general-purpose cache:
 *   - Read-only analytics only. Never wrap anything that writes, and never wrap
 *     anything whose staleness a user could act on incorrectly. A billing figure
 *     that is 60 s old is fine; a credit balance that decides an API call is not.
 *   - Errors are never cached. A failed aggregate must retry on the next request,
 *     not serve a cached failure for the rest of the TTL.
 *   - Bounded. Keys embed query parameters (`?hours=N`), so an unbounded map is a
 *     memory leak reachable by anyone who can vary a query string. The CP already
 *     had one 4 GiB RSS incident; this will not be the next one.
 */

type Entry = { at: number; value: unknown };

/**
 * Cap on distinct cache keys. Every admin analytics endpoint keys on a small set
 * of windows in practice, so this is generous; it exists so a caller cycling
 * `?hours=` cannot grow the map without limit. Eviction is oldest-first by insert
 * time, which for a Map is simply its iteration order.
 */
export const MAX_KEYS = 256;

const cache = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();

/** Test seam. Never call this from request-handling code. */
export function _resetAnalyticsCache(): void {
  cache.clear();
  inflight.clear();
}

/** Observability seam — how many keys are resident right now. */
export function analyticsCacheSize(): number {
  return cache.size;
}

function remember(key: string, value: unknown): void {
  // Refreshing an existing key must not change its eviction position from
  // "oldest insert" to "most recent write" silently — delete first so the
  // Map's insertion order stays meaningful and the LRU-ish eviction below is
  // predictable rather than accidental.
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  while (cache.size > MAX_KEYS) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

/**
 * Serve `key` from cache when fresh, otherwise compute it exactly once.
 *
 * @param key   cache identity — include every parameter that changes the result
 * @param ttlMs how long a computed value stays servable
 * @param fn    the expensive read; must be side-effect free
 */
export async function cachedAnalytics<T>(key: string, ttlMs: number, fn: () => Promise<T>, opts: { staleMs?: number } = {}): Promise<T> {
  const hit = cache.get(key);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit && age < ttlMs) return hit.value as T;

  // Someone is already computing this exact key — join them rather than issuing
  // a second copy of the same aggregate. This is the whole point on a database
  // that is already the bottleneck.
  const running = inflight.get(key);

  // STALE-WHILE-REVALIDATE (opts.staleMs). Past its TTL but younger than
  // staleMs, the last value answers at once and ONE background refresh
  // recomputes it. Without this the first poll after every expiry waited the
  // whole aggregate on a request: prod 2026-11-03, the admin panel's
  // capacity.json counted every live sandbox by state (13.9 s cold) behind a
  // 10 s TTL, so nearly every poll paid it, and two such reads plus
  // top-orgs.json stalled the request pool 13:34-13:36 (GETs to 30 s).
  if (hit && opts.staleMs !== undefined && age < opts.staleMs) {
    if (!running) {
      refresh(key, fn).catch((e: any) => console.warn(`[analytics] background refresh of ${key} failed: ${e?.message ?? e}`));
    }
    return hit.value as T;
  }
  if (running) return running as Promise<T>;
  return refresh(key, fn);
}

/** Compute `key` once, remember it, and let every concurrent caller share the promise. */
function refresh<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const p = (async () => {
    try {
      const value = await fn();
      remember(key, value);
      return value;
    } finally {
      // Cleared in `finally`, not after `remember`: on a thrown error the key
      // must become computable again immediately. Leaving a rejected promise in
      // `inflight` would make one transient failure permanent for every later
      // caller that joined it.
      inflight.delete(key);
    }
  })();

  inflight.set(key, p);
  return p;
}
