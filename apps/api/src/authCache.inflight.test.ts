// An eviction must not be undone by a read that was already in flight.
//
// The sequence: a request misses, its loader reads the api_keys row; before the
// loader returns, the key is revoked and evict() runs (locally after commit, or
// from another process through authInvalidation.ts); then the loader returns the
// row it read BEFORE the revoke and stores it. The eviction is gone and the
// revoked key authenticates for a fresh 30 s. On a regional control plane the
// window is one replica read; behind a saturated pool it is as long as the
// queue. authCache.ts note 3a.
//
// The in-flight request itself may still be answered with the row it read — it
// arrived before the revoke was visible — but the row must not be REMEMBERED.

import { test, expect, describe, beforeEach } from 'bun:test';
import {
  cached, cachedPositive, evict, evictPrefix, invalidateFromRemote, invalidateAllFromRemote,
  authCacheKey, TTL_SESSION_MS, __clearAuthCacheForTests,
} from './authCache';

beforeEach(() => { __clearAuthCacheForTests(); });

/** A loader whose read happens now and whose answer arrives when released. */
function gatedLoader<T>(rowAtRead: T) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let loads = 0;
  const loader = async () => { loads++; const row = rowAtRead; await gate; return row; };
  return { loader, release, loads: () => loads };
}

const KEY_ROW = { id: 'key_1', prefix: 'pt_live_inflight', hash: 'h', revokedAt: null };

describe('a load in flight when its key is evicted', () => {
  test('cached(): answers its own request but is not stored — the next read reloads', async () => {
    const k = authCacheKey.apiKey('pt_live_inflight');
    const g = gatedLoader(KEY_ROW);
    const inFlight = cached(k, g.loader);
    evict(k);                          // the revoke commits while the read is in flight
    g.release();
    expect(await inFlight).toEqual(KEY_ROW);

    let reloads = 0;
    const afterRevoke = await cached(k, async () => { reloads++; return null; });
    expect(reloads).toBe(1);           // went to the database, did not serve the stale row
    expect(afterRevoke).toBeNull();
  });

  test('the same holds for an eviction that arrives from another process', async () => {
    const k = authCacheKey.apiKey('pt_live_remote');
    const g = gatedLoader(KEY_ROW);
    const inFlight = cached(k, g.loader);
    invalidateFromRemote([k]);
    g.release();
    await inFlight;
    expect(await cached(k, async () => null)).toBeNull();
  });

  test('cachedPositive(): a session read racing its revocation is not stored', async () => {
    const k = authCacheKey.session('sess_inflight');
    const g = gatedLoader({ activeOrganizationId: 'org_a', impersonatedBy: null });
    const inFlight = cachedPositive(k, TTL_SESSION_MS, g.loader);
    evict(k);
    g.release();
    await inFlight;
    expect(await cachedPositive(k, TTL_SESSION_MS, async () => null)).toBeNull();
  });

  test('evictPrefix() reaches loads in flight, not only stored entries', async () => {
    const k = authCacheKey.member('org_p', 'usr_p');
    const g = gatedLoader({ role: 'admin' });
    const inFlight = cached(k, g.loader);
    evictPrefix(authCacheKey.memberOrgPrefix('org_p'));
    g.release();
    await inFlight;
    expect(await cached(k, async () => null)).toBeNull();
  });

  test('a flush reaches loads in flight too', async () => {
    const k = authCacheKey.apiKey('pt_live_flush');
    const g = gatedLoader(KEY_ROW);
    const inFlight = cached(k, g.loader);
    invalidateAllFromRemote();
    g.release();
    await inFlight;
    expect(await cached(k, async () => null)).toBeNull();
  });

  test('an eviction of a DIFFERENT key leaves the load storable (no collateral misses)', async () => {
    const k = authCacheKey.apiKey('pt_live_mine');
    const g = gatedLoader(KEY_ROW);
    const inFlight = cached(k, g.loader);
    evict(authCacheKey.apiKey('pt_live_other'));
    g.release();
    await inFlight;
    let reloads = 0;
    expect(await cached<typeof KEY_ROW>(k, async () => { reloads++; return null; })).toEqual(KEY_ROW);
    expect(reloads).toBe(0);
  });

  test('a load that settles after the eviction leaves no bookkeeping behind', async () => {
    const k = authCacheKey.apiKey('pt_live_settle');
    const g = gatedLoader(KEY_ROW);
    const inFlight = cached(k, g.loader);
    evict(k);
    g.release();
    await inFlight;
    // A later, unraced load is stored as normal.
    let loads = 0;
    await cached(k, async () => { loads++; return KEY_ROW; });
    await cached(k, async () => { loads++; return KEY_ROW; });
    expect(loads).toBe(1);
  });

  test('a loader that throws is still never cached, and leaves the key loadable', async () => {
    const k = authCacheKey.apiKey('pt_live_throw');
    await expect(cached(k, async () => { throw new Error('connection lost'); })).rejects.toThrow('connection lost');
    let loads = 0;
    await cached(k, async () => { loads++; return KEY_ROW; });
    await cached(k, async () => { loads++; return KEY_ROW; });
    expect(loads).toBe(1);
  });
});
