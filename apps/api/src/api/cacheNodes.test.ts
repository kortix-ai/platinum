import { afterEach, describe, expect, test } from 'bun:test';
import { CACHE_GRANT_PURPOSE, resetCacheGrantSignerForTest } from '../cacheGrant';
import { cacheNodeEligibleForTopology } from '../cacheTopology';
import {
  CACHE_NODE_CAPACITY_SCHEMA,
  CACHE_NODE_MAX_CAPACITY_BYTES,
  cacheGrantEnrollmentIdentity,
  cacheNodeCapacityCeiling,
  cacheNodeEnrollmentReadiness,
  cacheNodeFault,
  cacheNodeShouldServeData,
  normalizeCacheEndpoint,
} from './cacheNodes';

const oldGrantKey = process.env.PT_CACHE_GRANT_PRIVATE_KEY;
const oldGrantKid = process.env.PT_CACHE_GRANT_ACTIVE_KID;
const oldPreviousGrantKeys = process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
const oldProduction = process.env.PT_PRODUCTION;

afterEach(() => {
  if (oldGrantKey === undefined) delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
  else process.env.PT_CACHE_GRANT_PRIVATE_KEY = oldGrantKey;
  if (oldGrantKid === undefined) delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
  else process.env.PT_CACHE_GRANT_ACTIVE_KID = oldGrantKid;
  if (oldPreviousGrantKeys === undefined) delete process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS;
  else process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = oldPreviousGrantKeys;
  if (oldProduction === undefined) delete process.env.PT_PRODUCTION;
  else process.env.PT_PRODUCTION = oldProduction;
  resetCacheGrantSignerForTest();
});

describe('normalizeCacheEndpoint', () => {
  test('canonicalises secure public and private endpoints', () => {
    expect(normalizeCacheEndpoint('https://cache.example.com/')).toBe('https://cache.example.com');
    expect(normalizeCacheEndpoint('https://10.2.3.4:8443')).toBe('https://10.2.3.4:8443');
    expect(normalizeCacheEndpoint('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080');
    expect(normalizeCacheEndpoint('http://[::1]:8080')).toBe('http://[::1]:8080');
  });

  test('rejects secrets and routing material in endpoint configuration', () => {
    expect(() => normalizeCacheEndpoint('https://user:secret@cache.example.com')).toThrow('credentials');
    expect(() => normalizeCacheEndpoint('https://cache.example.com/?token=secret')).toThrow('query');
    expect(() => normalizeCacheEndpoint('https://cache.example.com/v1/data')).toThrow('path');
  });

  test('does not permit cleartext on public, private, link-local, or DNS endpoints', () => {
    expect(() => normalizeCacheEndpoint('http://203.0.113.7:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://10.2.3.4:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://169.254.1.2:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://cache.internal:8080')).toThrow('loopback');
    expect(() => normalizeCacheEndpoint('http://localhost:8080')).toThrow('literal loopback');
  });
});

describe('cacheGrantEnrollmentIdentity', () => {
  test('returns the canonical raw Ed25519 public key and fixed purpose', () => {
    process.env.PT_PRODUCTION = '1';
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = Buffer.alloc(32, 19).toString('base64url');
    const previous = Buffer.alloc(32, 29).toString('base64url');
    process.env.PT_CACHE_GRANT_PREVIOUS_PUBLIC_KEYS = JSON.stringify([
      { kid: 'prod-2026-07', public_key: previous },
    ]);
    resetCacheGrantSignerForTest();

    const identity = cacheGrantEnrollmentIdentity();
    expect(identity?.data_plane_grant_purpose).toBe(CACHE_GRANT_PURPOSE);
    expect(identity?.data_plane_grant_active_kid).toBe('prod-2026-08');
    expect(identity?.data_plane_grant_public_key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(identity?.data_plane_grant_public_keys).toEqual([
      { kid: 'prod-2026-08', public_key: identity!.data_plane_grant_public_key },
      { kid: 'prod-2026-07', public_key: previous },
    ]);
    const decoded = Buffer.from(identity!.data_plane_grant_public_key, 'base64url');
    expect(decoded.byteLength).toBe(32);
    expect(decoded.toString('base64url')).toBe(identity!.data_plane_grant_public_key);
  });

  test('fails closed in production without a configured stable signer', () => {
    process.env.PT_PRODUCTION = '1';
    delete process.env.PT_CACHE_GRANT_ACTIVE_KID;
    delete process.env.PT_CACHE_GRANT_PRIVATE_KEY;
    resetCacheGrantSignerForTest();
    expect(cacheGrantEnrollmentIdentity()).toBeNull();
  });

  test('rejects a malformed production signing seed', () => {
    process.env.PT_PRODUCTION = '1';
    process.env.PT_CACHE_GRANT_ACTIVE_KID = 'prod-2026-08';
    process.env.PT_CACHE_GRANT_PRIVATE_KEY = 'not-a-canonical-ed25519-seed';
    resetCacheGrantSignerForTest();
    expect(() => cacheGrantEnrollmentIdentity()).toThrow('decode canonically');
  });
});

describe('cacheNodeEnrollmentReadiness', () => {

  test('uses the explicit 32 TB cache-node ceiling shared with agent and installer', () => {
    expect(CACHE_NODE_MAX_CAPACITY_BYTES).toBe(32_000_000_000_000);
    expect(CACHE_NODE_MAX_CAPACITY_BYTES).toBeGreaterThan(7_680_000_000_000);
    expect(Number.isSafeInteger(CACHE_NODE_MAX_CAPACITY_BYTES)).toBe(true);
    expect(CACHE_NODE_CAPACITY_SCHEMA.safeParse(CACHE_NODE_MAX_CAPACITY_BYTES).success).toBe(true);
    expect(CACHE_NODE_CAPACITY_SCHEMA.safeParse(CACHE_NODE_MAX_CAPACITY_BYTES + 1).success).toBe(false);
  });
  test('keeps a newly enrolled node out of topology until its first heartbeat', () => {
    expect(cacheNodeEnrollmentReadiness()).toEqual({
      state: 'ready',
      lastHeartbeat: null,
    });
  });

  test('the raise ceiling is plan approval\'s 70%-of-free, corrected for what the cache holds', () => {
    // The agent reports FREE bytes, and the cache's own objects are not free —
    // without adding used_bytes back, every raise would be measured against a
    // basis that shrinks as the node fills, and a full node could never grow.
    expect(cacheNodeCapacityCeiling(4_000_000_000, 100_000_000)).toBe(2_870_000_000);
    // At plan-approval time used_bytes is 0, so it is the identical formula.
    expect(cacheNodeCapacityCeiling(1_000, 0)).toBe(Math.floor(1_000 * 0.7));
    expect(cacheNodeCapacityCeiling(0, 0)).toBe(0);
    expect(Number.isInteger(cacheNodeCapacityCeiling(7, 0))).toBe(true);
  });

  test('drain excludes new discovery while preserving already-issued grants', () => {
    // cacheTopology filters strictly to ready; heartbeat serving deliberately
    // remains true during the bounded drain window.
    expect(cacheNodeShouldServeData('ready')).toBe(true);
    expect(cacheNodeEligibleForTopology('ready')).toBe(true);
    expect(cacheNodeShouldServeData('draining')).toBe(true);
    expect(cacheNodeEligibleForTopology('draining')).toBe(false);
    expect(cacheNodeShouldServeData('disabled')).toBe(false);
    expect(cacheNodeEligibleForTopology('disabled')).toBe(false);
    expect(cacheNodeShouldServeData('unknown')).toBe(false);
  });
});

describe('cacheNodeFault', () => {
  const ready = (metadata: Record<string, unknown>, ageMs = 1_000) => ({
    state: 'ready',
    lastHeartbeat: new Date(Date.now() - ageMs),
    metadata,
  });

  test('a healthy, fresh node has no fault', () => {
    expect(cacheNodeFault(ready({ disk_healthy: true }))).toBeNull();
    expect(cacheNodeFault(ready({}))).toBeNull();
  });

  test('a node briefly between beats is not a fault', () => {
    // This is the distinction from `healthy`, which is a 30-second freshness
    // question and goes false during any restart.
    expect(cacheNodeFault(ready({ disk_healthy: true }, 45_000))).toBeNull();
  });

  test('five minutes of silence is stale, and a node that never beat is too', () => {
    expect(cacheNodeFault(ready({ disk_healthy: true }, 5 * 60_000))).toBe('stale');
    expect(cacheNodeFault({ state: 'ready', lastHeartbeat: null, metadata: {} })).toBe('stale');
  });

  test('names each self-reported fault, worst first', () => {
    expect(cacheNodeFault(ready({ storage_guard_error: 'marker missing', disk_healthy: false }))).toBe('storage_guard');
    expect(cacheNodeFault(ready({ disk_healthy: false, serve_refusal: 'budget too big' }))).toBe('disk');
    expect(cacheNodeFault(ready({ serve_refusal: 'budget too big', index_limited_by: 'inodes' }))).toBe('refusing');
    expect(cacheNodeFault(ready({ index_limited_by: 'inodes' }))).toBe('index_limited');
  });

  test('empty strings are not faults', () => {
    expect(cacheNodeFault(ready({ storage_guard_error: '', serve_refusal: '  ', index_limited_by: '' }))).toBeNull();
  });

  test('a node that is not ready has no fault to report', () => {
    // Draining and disabled are deliberate operator states, not incidents.
    for (const state of ['draining', 'disabled', 'registering']) {
      expect(cacheNodeFault({ state, lastHeartbeat: null, metadata: { disk_healthy: false } })).toBeNull();
    }
  });
});
