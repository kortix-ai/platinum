// How long the spend guard's local month-to-date sum is reused (spendLocalCache.ts).
//
// Prod 2026-12-08/09, 24 h: the guard re-read one limited org's month every five
// minutes, 4.8 s a read (p50, max 12.2 s) on an IO-bound database, whatever the
// read cost. A read that expensive is now reused for 360 times its cost; a cheap
// one is refreshed every five minutes as before, and none is kept past an hour.
import { test, expect, beforeEach } from 'bun:test';
import * as local from './spendLocalCache';

const { cachedLocal, __resetLocalSpendCache } = local;

const MIN = 60_000;

beforeEach(() => __resetLocalSpendCache());

/** A compute that counts its calls and takes `ms` to answer. */
function reader(ms: number) {
  const r = { calls: 0, fn: async () => { r.calls++; if (ms > 0) await Bun.sleep(ms); return { sandbox: r.calls, volume: 0 }; } };
  return r;
}

test('localFreshMs: five minutes for a cheap read, 360x the cost for an expensive one, never past an hour', () => {
  const { localFreshMs } = local;
  expect(localFreshMs(0)).toBe(5 * MIN);
  expect(localFreshMs(20)).toBe(5 * MIN);              // a 20 ms read: 7.2 s scaled, the floor holds
  expect(localFreshMs(5_000)).toBe(30 * MIN);          // prod's p50 guard read, 4.8-5 s
  expect(localFreshMs(12_150)).toBe(60 * MIN);         // prod's slowest one: capped
  expect(localFreshMs(Number.NaN)).toBe(5 * MIN);
  expect(localFreshMs(-1)).toBe(5 * MIN);
});

test('an expensive read is reused past five minutes instead of read again', async () => {
  const r = reader(1_000);                              // 1 s: reused for 6 minutes
  expect(await cachedLocal('org:exp', r.fn, 5_000)).toEqual({ sandbox: 1, volume: 0 });
  expect(r.calls).toBe(1);
  const later = Date.now() + 5.5 * MIN;
  expect(await cachedLocal('org:exp', r.fn, 0, later)).toEqual({ sandbox: 1, volume: 0 });
  await Bun.sleep(20);
  expect(r.calls).toBe(1);                              // main read it again here, every 5 minutes
});

test('a cheap read is still refreshed every five minutes', async () => {
  const r = reader(0);
  await cachedLocal('org:cheap', r.fn, 1_000);
  expect(r.calls).toBe(1);
  const later = Date.now() + 5.5 * MIN;
  await cachedLocal('org:cheap', r.fn, 1_000, later);
  expect(r.calls).toBe(2);
});

test('an expensive read is refreshed once its reuse is over, and the last value answers meanwhile', async () => {
  const r = reader(1_000);
  await cachedLocal('org:over', r.fn, 5_000);
  const later = Date.now() + 61 * MIN;                  // past 360 x 1 s and past the hour cap
  // Budget 0, as the sweep calls it: the last known value answers at once.
  expect(await cachedLocal('org:over', r.fn, 0, later)).toEqual({ sandbox: 1, volume: 0 });
  expect(r.calls).toBe(2);                              // the refresh started in the background
  await Bun.sleep(1_100);
  expect(await cachedLocal('org:over', r.fn, 0)).toEqual({ sandbox: 2, volume: 0 });
});
