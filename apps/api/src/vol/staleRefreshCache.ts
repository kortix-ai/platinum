// A per-key value that answers from memory and refreshes behind the caller.
//
// Built for GET /v1/volumes/limits' used_stored_bytes (api/volumes.ts): the
// figure costs a scan of every commit since each volume's last sweep, 10-30 s
// for a busy org on prod 2026-11-02, and a plain TTL cache still made the
// caller that missed wait for the whole scan, then cached nothing when that
// scan hit the 30 s statement timeout, so the next call scanned again.
//
//   - Fresh (younger than ttlMs): the remembered value, no query.
//   - Stale: the remembered value at once, and one refresh behind it.
//   - Never fetched: the caller waits for the first fetch.
//   - One fetch per key at a time, whoever asks.
//   - A failed refresh keeps the last value; a failed first fetch rejects
//     and the next call tries again.
export type StaleRefreshCache<V> = {
  get(key: string): Promise<V>;
  /** Test and operator visibility. */
  size(): number;
};

export function staleRefreshCache<V>(
  fetch: (key: string) => Promise<V>,
  opts: { ttlMs: number; maxKeys?: number; now?: () => number },
): StaleRefreshCache<V> {
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  const entries = new Map<string, { at: number; value?: V; has: boolean; inflight?: Promise<V> }>();
  const refresh = (key: string, e: { at: number; value?: V; has: boolean; inflight?: Promise<V> }): Promise<V> => {
    if (!e.inflight) {
      // The marker is cleared in the fetch's own settle handlers, not in a
      // .finally() chained after it: that ran a few microtasks late, and a
      // stale read in between joined the settled fetch and never refreshed.
      const p: Promise<V> = fetch(key).then(
        (v) => { e.value = v; e.has = true; e.at = now(); if (e.inflight === p) e.inflight = undefined; return v; },
        (err) => { if (e.inflight === p) e.inflight = undefined; throw err; },
      );
      e.inflight = p;
    }
    return e.inflight;
  };
  return {
    get(key: string): Promise<V> {
      let e = entries.get(key);
      if (!e) {
        if (entries.size >= maxKeys) entries.clear();
        e = { at: 0, has: false };
        entries.set(key, e);
      }
      if (e.has && now() - e.at < opts.ttlMs) return Promise.resolve(e.value as V);
      const p = refresh(key, e);
      if (e.has) {
        p.catch(() => {}); // stale answer below; the failure only means the next call tries again
        return Promise.resolve(e.value as V);
      }
      return p;
    },
    size: () => entries.size,
  };
}
