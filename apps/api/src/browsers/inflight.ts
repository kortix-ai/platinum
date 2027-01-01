/**
 * One call in flight per key: a caller that arrives while the same key's call runs gets that
 * call's result instead of starting another. For the read-time CDP probe (service.ts
 * cdpAnswering): each probe starts a node process inside the guest, and under a memory stall
 * one takes up to its exec timeout (6 s) to answer. Three readers polling a browser every second
 * plus a cdp-url mint every 3 s held 4 such processes at once in a 2 GB guest, up to 219 MB of
 * it, while its swap was full (e2e 2026-12-03). With this, reads of one browser share one probe
 * per API process. What sharing costs: a healthy probe answers in milliseconds, so a read that
 * joins one sees an answer no older than that; on a stalled guest a joined probe can be up to its
 * exec timeout plus the RPC slack old (about 8 s); and one transient exec failure makes every read
 * that joined it see `unresponsive` for that moment, where each would have asked on its own.
 */
export function inFlightOnce<K, V>(): (key: K, run: () => Promise<V>) => Promise<V> {
  const running = new Map<K, Promise<V>>();
  return (key, run) => {
    const have = running.get(key);
    if (have) return have;
    const p = (async () => {
      try { return await run(); }
      finally { running.delete(key); }
    })();
    running.set(key, p);
    return p;
  };
}
