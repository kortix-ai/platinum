// cachedPositive(): remember a row, never remember its absence.
//
// The bauth_session read in authenticate() fails closed on a missing row —
// missing means revoked. Caching that null, even briefly, would be a negative
// cache on a revocation check. Caching the row for a few seconds only delays
// the next check by that long, which is the window the cookie cache already
// allows. These tests pin that asymmetry, the caller-chosen TTL, and that a
// throwing loader is never cached.

import { test, expect, describe, beforeEach, afterEach } from 'bun:test';
import {
  cachedPositive, cached, evict, authCacheKey, TTL_SESSION_MS,
  __clearAuthCacheForTests, __setClockForTests, __resetClockForTests, authCacheStats,
} from './authCache';

let t = 1_000_000;
beforeEach(() => { __clearAuthCacheForTests(); t = 1_000_000; __setClockForTests(() => t); });
afterEach(() => { __resetClockForTests(); });

describe('positive answers', () => {
  test('are served from memory until the caller\'s TTL passes', async () => {
    let loads = 0;
    const load = async () => { loads++; return { activeOrganizationId: 'org_a', impersonatedBy: null }; };
    const k = authCacheKey.session('sess_1');
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toEqual({ activeOrganizationId: 'org_a', impersonatedBy: null });
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toEqual({ activeOrganizationId: 'org_a', impersonatedBy: null });
    expect(loads).toBe(1);
    t += TTL_SESSION_MS + 1;
    await cachedPositive(k, TTL_SESSION_MS, load);
    expect(loads).toBe(2);
  });

  test('eviction makes the next read go to the loader — how an org switch stays immediate locally', async () => {
    let org = 'org_a';
    const load = async () => ({ activeOrganizationId: org, impersonatedBy: null });
    const k = authCacheKey.session('sess_2');
    expect((await cachedPositive(k, TTL_SESSION_MS, load))!.activeOrganizationId).toBe('org_a');
    org = 'org_b';
    expect((await cachedPositive(k, TTL_SESSION_MS, load))!.activeOrganizationId).toBe('org_a');   // remembered
    evict(k);
    expect((await cachedPositive(k, TTL_SESSION_MS, load))!.activeOrganizationId).toBe('org_b');   // fresh
  });
});

describe('null answers', () => {
  test('are NEVER remembered: a revoked session is re-checked on every request', async () => {
    let loads = 0;
    const load = async () => { loads++; return null; };
    const k = authCacheKey.session('sess_gone');
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toBeNull();
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toBeNull();
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toBeNull();
    expect(loads).toBe(3);
  });

  test('…which is exactly where cached() differs', async () => {
    let loads = 0;
    const load = async () => { loads++; return null; };
    await cached('apikey:nope', load);
    await cached('apikey:nope', load);
    expect(loads).toBe(1);
  });

  test('a row that disappears is noticed as soon as the TTL passes', async () => {
    let present = true;
    const load = async () => (present ? { activeOrganizationId: 'org_a', impersonatedBy: null } : null);
    const k = authCacheKey.session('sess_3');
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).not.toBeNull();
    present = false;
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).not.toBeNull();   // still within TTL
    t += TTL_SESSION_MS + 1;
    expect(await cachedPositive(k, TTL_SESSION_MS, load)).toBeNull();
  });
});

describe('failures', () => {
  test('a throwing loader is not cached and the error propagates', async () => {
    let loads = 0;
    const load = async () => { loads++; throw new Error('connection reset'); };
    const k = authCacheKey.session('sess_4');
    await expect(cachedPositive(k, TTL_SESSION_MS, load)).rejects.toThrow('connection reset');
    await expect(cachedPositive(k, TTL_SESSION_MS, load)).rejects.toThrow('connection reset');
    expect(loads).toBe(2);
  });

  test('stats count the miss and the hit', async () => {
    const before = authCacheStats();
    const load = async () => ({ ok: true });
    await cachedPositive(authCacheKey.session('sess_5'), 1_000, load);
    await cachedPositive(authCacheKey.session('sess_5'), 1_000, load);
    const after = authCacheStats();
    expect(after.misses - before.misses).toBe(1);
    expect(after.hits - before.hits).toBe(1);
  });
});
