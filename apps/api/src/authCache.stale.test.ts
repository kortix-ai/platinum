// cached(): one load per key, and a verified row that outlives its TTL only
// while the database cannot answer (authCache.ts notes 7 and 8).

import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import {
  cached, evict, evictPrefix, invalidateAllFromRemote, authCacheKey, authCacheStats, STALE_GRACE_MS,
  __clearAuthCacheForTests, __setClockForTests, __resetClockForTests,
} from './authCache';
import { AuthOverloadedError } from './authSemaphore';

const TTL_HIT_MS = 30_000;
const TTL_MISS_MS = 3_000;
let t = 1_000_000;
beforeEach(() => { __clearAuthCacheForTests(); t = 1_000_000; __setClockForTests(() => t); });
afterEach(() => { __resetClockForTests(); });

const ROW = { id: 'key_1', hash: 'h' };
const closed = () => Object.assign(new Error('CONNECTION_CLOSED'), { code: 'CONNECTION_CLOSED' });
const k = authCacheKey.apiKey('pt_live_stale');

describe('single flight', () => {
  test('concurrent misses on one key share one load', async () => {
    let loads = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const all = Array.from({ length: 50 }, () => cached(k, async () => { loads++; await gate; return ROW; }));
    release();
    expect((await Promise.all(all)).every((v) => v === ROW)).toBe(true);
    expect(loads).toBe(1);
  });

  test('a failing shared load fails every joiner (nothing cached) and the next call retries', async () => {
    let loads = 0;
    const res = await Promise.all(Array.from({ length: 5 }, () =>
      cached(k, async () => { loads++; await Bun.sleep(1); throw closed(); }).catch((e) => e)));
    expect(res.every((e) => e.code === 'CONNECTION_CLOSED')).toBe(true);
    expect(loads).toBe(1);
    expect(await cached(k, async () => ROW)).toBe(ROW);
  });
});

describe('stale on unavailability', () => {
  test('infrastructure error inside the grace serves the verified row', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + STALE_GRACE_MS - 1;
    expect(await cached<typeof ROW>(k, async () => { throw closed(); })).toBe(ROW);
    expect(authCacheStats().staleServed).toBe(1);
  });

  test('auth overload inside the grace serves the verified row', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + 1;
    expect(await cached<typeof ROW>(k, async () => { throw new AuthOverloadedError('internal'); })).toBe(ROW);
  });

  test('past the grace the error surfaces', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + STALE_GRACE_MS + 1;
    await expect(cached(k, async () => { throw closed(); })).rejects.toThrow('CONNECTION_CLOSED');
  });

  test('an application error is never masked by a stale row', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + 1;
    const bug = Object.assign(new Error('syntax'), { code: '42601' });
    await expect(cached(k, async () => { throw bug; })).rejects.toBe(bug);
  });

  test('a negative entry is never served stale — a failure is not a verdict', async () => {
    await cached(k, async () => null);
    t += TTL_MISS_MS + 1;
    await expect(cached(k, async () => { throw closed(); })).rejects.toThrow('CONNECTION_CLOSED');
  });

  test('evict, evictPrefix and a remote flush all remove the stale fallback', async () => {
    for (const drop of [() => evict(k), () => evictPrefix('apikey:'), () => invalidateAllFromRemote()]) {
      __clearAuthCacheForTests();
      await cached(k, async () => ROW);
      t += TTL_HIT_MS + 1;
      drop();
      await expect(cached(k, async () => { throw closed(); })).rejects.toThrow('CONNECTION_CLOSED');
    }
  });

  test('joiners of an in-flight refresh get the verified row without waiting', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + 1;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const first = cached(k, async () => { await gate; return { ...ROW, fresh: true }; });
    const joiner = await cached<typeof ROW>(k, async () => { throw new Error('must not run'); });
    expect(joiner).toBe(ROW);
    release();
    expect(await first).toEqual({ ...ROW, fresh: true });
    expect(await cached<typeof ROW & { fresh?: boolean }>(k, async () => null)).toEqual({ ...ROW, fresh: true });   // refreshed row stored
  });

  test('a database answer of null replaces the row — revocation in the database wins', async () => {
    await cached(k, async () => ROW);
    t += TTL_HIT_MS + 1;
    expect(await cached(k, async () => null)).toBeNull();
    expect(await cached(k, async () => { throw closed(); })).toBeNull();          // the 3 s negative entry
  });
});

describe('bounds', () => {
  test('the store never exceeds its ceiling', async () => {
    for (let i = 0; i < 10_050; i++) await cached(`apikey:pt_live_k${i}`, async () => ROW);
    expect(authCacheStats().size).toBeLessThanOrEqual(10_000);
  });
});
