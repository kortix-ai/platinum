import { test, expect, beforeEach } from 'bun:test';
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
