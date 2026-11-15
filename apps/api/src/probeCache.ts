// A cached, single-flight probe, for the public health endpoints (server.ts
// /health and /health/deep).
//
// Those endpoints are exempt from the pre-auth gate, so each caches its database
// probe. A cache alone is not enough: while a probe is pending (a slow or
// stalled database, exactly when people are hitting /health), every hit that
// arrived saw an expired cache and ran its own query, each taking a pool
// connection. Here the pending probe is shared: one query at a time per probe.

/**
 * `run`'s answer, reused for `ttlMs` after it settles, and shared by every
 * caller while it runs. A rejection is not cached: every waiter gets it and the
 * next call probes again. Callers that want a failure cached return it as a
 * value instead (both health probes do).
 */
export function cachedProbe<T>(ttlMs: number, run: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  let cached: { ts: number; value: T } | null = null;
  let inflight: Promise<T> | null = null;
  return () => {
    if (cached && now() - cached.ts < ttlMs) return Promise.resolve(cached.value);
    if (inflight) return inflight;
    const p = (async () => {
      const value = await run();
      cached = { ts: now(), value };
      return value;
    })();
    inflight = p;
    // Cleared once settled. Assigned before this can run, so a probe that
    // settles at once cannot leave a stale `inflight` behind.
    p.then(() => { inflight = null; }, () => { inflight = null; });
    return p;
  };
}
