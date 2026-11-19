import { test, expect, beforeEach, setSystemTime } from 'bun:test';
import { cachedAnalytics, _resetAnalyticsCache, analyticsCacheSize, MAX_KEYS } from './analyticsCache';

beforeEach(() => _resetAnalyticsCache());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a fresh key is computed once and served from cache', async () => {
  let calls = 0;
  const fn = async () => { calls++; return 'v'; };

  expect(await cachedAnalytics('k', 10_000, fn)).toBe('v');
  expect(await cachedAnalytics('k', 10_000, fn)).toBe('v');
  expect(await cachedAnalytics('k', 10_000, fn)).toBe('v');
  expect(calls).toBe(1);
});

test('the value is recomputed once the TTL has passed', async () => {
  let calls = 0;
  const fn = async () => { calls++; return calls; };

  expect(await cachedAnalytics('k', 20, fn)).toBe(1);
  await sleep(35);
  expect(await cachedAnalytics('k', 20, fn)).toBe(2);
  expect(calls).toBe(2);
});

test('distinct keys do not share a value', async () => {
  await cachedAnalytics('a', 10_000, async () => 'A');
  await cachedAnalytics('b', 10_000, async () => 'B');
  expect(await cachedAnalytics('a', 10_000, async () => 'WRONG')).toBe('A');
  expect(await cachedAnalytics('b', 10_000, async () => 'WRONG')).toBe('B');
});

// THE DOGPILE CASE. This is the one a plain TTL cache does not solve: N admin
// tabs poll simultaneously, none of them has a cached value yet because the
// first has not returned, so without single-flight every one of them issues its
// own copy of a multi-hundred-thousand-row aggregate.
test('concurrent callers share ONE computation', async () => {
  let calls = 0;
  const fn = async () => { calls++; await sleep(25); return 'shared'; };

  const results = await Promise.all(Array.from({ length: 12 }, () => cachedAnalytics('hot', 10_000, fn)));

  expect(calls).toBe(1);
  expect(results).toEqual(Array(12).fill('shared'));
});

test('a failure is not cached — the next caller retries', async () => {
  let calls = 0;
  const fn = async () => {
    calls++;
    if (calls === 1) throw new Error('transient');
    return 'recovered';
  };

  await expect(cachedAnalytics('k', 10_000, fn)).rejects.toThrow('transient');
  expect(await cachedAnalytics('k', 10_000, fn)).toBe('recovered');
  expect(calls).toBe(2);
});

// Regression: if the rejected promise were left in `inflight`, every later
// caller would join it and one transient database blip would look permanent.
test('a rejected in-flight promise does not poison later callers', async () => {
  let calls = 0;
  const fn = async () => { calls++; await sleep(10); throw new Error('boom'); };

  const first = Array.from({ length: 4 }, () => cachedAnalytics('k', 10_000, fn));
  await Promise.allSettled(first);
  expect(calls).toBe(1);                     // they shared the failure

  expect(await cachedAnalytics('k', 10_000, async () => 'ok')).toBe('ok');
});

test('the key space is bounded — a varying query string cannot grow it forever', async () => {
  for (let i = 0; i < MAX_KEYS + 80; i++) {
    await cachedAnalytics(`hours=${i}`, 10_000, async () => i);
  }
  expect(analyticsCacheSize()).toBeLessThanOrEqual(MAX_KEYS);
});

test('eviction is oldest-first, so the most recent keys survive', async () => {
  for (let i = 0; i < MAX_KEYS + 10; i++) {
    await cachedAnalytics(`k${i}`, 10_000, async () => i);
  }
  // The newest key must still be a cache hit.
  let recomputed = false;
  await cachedAnalytics(`k${MAX_KEYS + 9}`, 10_000, async () => { recomputed = true; return -1; });
  expect(recomputed).toBe(false);
});

test('a ttl of 0 disables caching without breaking single-flight', async () => {
  let calls = 0;
  const fn = async () => { calls++; return calls; };
  await cachedAnalytics('k', 0, fn);
  await cachedAnalytics('k', 0, fn);
  expect(calls).toBe(2);
});

// STALE-WHILE-REVALIDATE. Prod 2026-11-03: capacity.json's 13.9 s count sat
// behind a 10 s TTL, so the first poll after every expiry waited it on the
// request, and the admin panel stalled the request pool. Within staleMs a
// caller never waits on a recomputation it does not need to see this instant.
test('past the TTL but within staleMs: the last value answers at once and one refresh runs behind it', async () => {
  // The clock is pinned: Date.now() moves only when the test moves it. On wall time this test raced its own
  // 20 ms TTL: on a loaded CI runner the sleep after the refresh outlasted it, the fresh value went stale again
  // and a second refresh ran (api-unit, 2026-11-15: "Expected: 2, Received: 3"), and the 15 ms bound on the
  // stale reads could trip the same way.
  const t = Date.now();
  setSystemTime(new Date(t));
  try {
    let calls = 0;
    let release: () => void = () => {};
    const fn = async () => {
      calls++;
      if (calls > 1) await new Promise<void>((r) => { release = r; });
      return calls;
    };
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe(1);
    setSystemTime(new Date(t + 35));   // past the TTL, well within staleMs
    // Both answer while the refresh is still parked on release(): a caller that waited on it would hang here.
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe(1);   // stale, not blocked
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe(1);   // still one refresh
    expect(calls).toBe(2);
    release();
    await sleep(5);   // real timers: lets the parked refresh finish; the pinned clock does not move
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe(2);  // the refresh landed
    expect(calls).toBe(2);
  } finally {
    setSystemTime();   // the real clock again
  }
});

test('a background refresh that fails keeps the stale value and never throws to the caller', async () => {
  let calls = 0;
  const fn = async () => { calls++; if (calls > 1) throw new Error('db down'); return 'old'; };
  const warn = console.warn; const lines: string[] = []; console.warn = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe('old');
    await sleep(35);
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe('old');
    await sleep(5);
    expect(lines.join('\n')).toContain('background refresh of k failed: db down');
    expect(await cachedAnalytics('k', 20, fn, { staleMs: 10_000 })).toBe('old');   // a failure is not cached
    expect(calls).toBe(3);
  } finally { console.warn = warn; }
});

test('past staleMs, or with no staleMs, the caller waits for a fresh value as before', async () => {
  let calls = 0;
  const fn = async () => { calls++; return calls; };
  expect(await cachedAnalytics('a', 10, fn, { staleMs: 20 })).toBe(1);
  await sleep(35);
  expect(await cachedAnalytics('a', 10, fn, { staleMs: 20 })).toBe(2);   // too old to serve
  let n = 0;
  const g = async () => { n++; return n; };
  expect(await cachedAnalytics('b', 10, g)).toBe(1);
  await sleep(25);
  expect(await cachedAnalytics('b', 10, g)).toBe(2);                     // no staleMs: blocking refresh
});
