import { expect, test } from 'bun:test';
import { staleRefreshCache } from './staleRefreshCache';

/** A fetch whose calls the test settles by hand, so ordering is explicit. */
function manualFetch() {
  const calls: Array<{ key: string; resolve: (v: number) => void; reject: (e: Error) => void }> = [];
  const fetch = (key: string) => new Promise<number>((resolve, reject) => { calls.push({ key, resolve, reject }); });
  return { fetch, calls };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test('the first call waits for the fetch; a fresh value answers with no fetch', async () => {
  let t = 0;
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, now: () => t });
  const first = c.get('org');
  expect(f.calls.length).toBe(1);
  f.calls[0].resolve(7);
  expect(await first).toBe(7);
  t = 999;
  expect(await c.get('org')).toBe(7);
  expect(f.calls.length).toBe(1);
});

test('a stale value answers at once and starts exactly one refresh', async () => {
  let t = 0;
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, now: () => t });
  const first = c.get('org'); f.calls[0].resolve(1); await first;
  t = 5000;
  // Three callers while the refresh runs: all get the old value now, one fetch.
  expect(await c.get('org')).toBe(1);
  expect(await c.get('org')).toBe(1);
  expect(await c.get('org')).toBe(1);
  expect(f.calls.length).toBe(2);
  f.calls[1].resolve(2); await tick();
  expect(await c.get('org')).toBe(2);
  expect(f.calls.length).toBe(2); // fresh again: no third fetch
});

test('callers of a key that was never fetched share one fetch', async () => {
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, now: () => 0 });
  const a = c.get('org'); const b = c.get('org');
  expect(f.calls.length).toBe(1);
  f.calls[0].resolve(3);
  expect([await a, await b]).toEqual([3, 3]);
});

test('a failed refresh keeps the last value, and the next call tries again', async () => {
  let t = 0;
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, now: () => t });
  const first = c.get('org'); f.calls[0].resolve(10); await first;
  t = 5000;
  expect(await c.get('org')).toBe(10);
  f.calls[1].reject(new Error('statement timeout')); await tick();
  expect(await c.get('org')).toBe(10); // still the last good value
  expect(f.calls.length).toBe(3);      // and another refresh is under way
  f.calls[2].resolve(11); await tick();
  expect(await c.get('org')).toBe(11);
});

test('a failed first fetch rejects, and is not remembered', async () => {
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, now: () => 0 });
  const first = c.get('org');
  f.calls[0].reject(new Error('statement timeout'));
  await expect(first).rejects.toThrow('statement timeout');
  await tick();
  const second = c.get('org');
  expect(f.calls.length).toBe(2);
  f.calls[1].resolve(4);
  expect(await second).toBe(4);
});

test('keys are independent, and the map is bounded', async () => {
  const f = manualFetch();
  const c = staleRefreshCache(f.fetch, { ttlMs: 1000, maxKeys: 2, now: () => 0 });
  const a = c.get('a'); const b = c.get('b');
  f.calls[0].resolve(1); f.calls[1].resolve(2);
  expect([await a, await b]).toEqual([1, 2]);
  const x = c.get('c'); // third key: the map is cleared rather than grow past 2
  expect(c.size()).toBe(1);
  f.calls[2].resolve(3);
  expect(await x).toBe(3);
});
