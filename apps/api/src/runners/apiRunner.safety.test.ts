// API runner VMs and the runner fleet's two protections: the host pool's
// fallback (runners.host_pool_fallback) and the region's spawn budget
// (runners.spawns_per_min_global / _restricted), both as GitHub runner VMs get them.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { __setConfigValueForTest, K } from '../config';
import { apiRunnerPool } from './apiRunners';
import { resetSpawnRate, returnSpawn, spawnRoom, takeSpawn } from './abuseResponse';

const PAYING = 'org_paying_safety', FREE = 'org_free_safety';
const KEYS = [K.RUNNERS_HOST_POOL, K.RUNNERS_HOST_POOL_FALLBACK, K.ORG_OVERRIDES,
  K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED];

beforeEach(() => {
  __setConfigValueForTest(K.ORG_OVERRIDES, { [PAYING]: { tier: 'pro' } });
  resetSpawnRate();
});
afterEach(() => { for (const k of KEYS) __setConfigValueForTest(k, undefined); resetSpawnRate(); });

describe('API runner pool fallback (runners.host_pool_fallback)', () => {
  test('on (the default): a paying org\'s runner asks for the pool and may spill onto the general fleet', () => {
    __setConfigValueForTest(K.RUNNERS_HOST_POOL, 'fast');
    expect(apiRunnerPool(PAYING)).toEqual({ pool: 'fast', pool_fallback: 'any' });
  });

  test('off: the pool with no fallback, as a GitHub runner VM\'s create (image.ts sandboxSpec)', () => {
    __setConfigValueForTest(K.RUNNERS_HOST_POOL, 'fast');
    __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, false);
    expect(apiRunnerPool(PAYING)).toEqual({ pool: 'fast', pool_fallback: 'none' });
  });

  test('no pool, or a restricted org: no pool and no fallback, whatever the knob', () => {
    for (const v of [true, false]) {
      __setConfigValueForTest(K.RUNNERS_HOST_POOL_FALLBACK, v);
      __setConfigValueForTest(K.RUNNERS_HOST_POOL, 'fast');
      expect(apiRunnerPool(FREE)).toBeNull();
      __setConfigValueForTest(K.RUNNERS_HOST_POOL, '');
      expect(apiRunnerPool(PAYING)).toBeNull();
    }
  });
});

describe('API runner creates take the region spawn budget (runners.spawns_per_min_global)', () => {
  test('a create takes one; once the minute is spent the next is refused with how long until it has room', () => {
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 3);
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) expect(takeSpawn(PAYING, t0 + i * 1000)).toEqual({ ok: true });
    expect(spawnRoom(PAYING, t0 + 3000)).toBe(0);
    // The first grant (t0) leaves the window at t0 + 60s: 57s after t0 + 3s.
    expect(takeSpawn(PAYING, t0 + 3000)).toEqual({ ok: false, retryAfterS: 57 });
    expect(takeSpawn(PAYING, t0 + 60_001)).toEqual({ ok: true });
  });

  test('the controller\'s GitHub runner VMs and API runners share one budget', async () => {
    const { grantSpawns } = await import('./abuseResponse');
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 2);
    grantSpawns('org_other', 2, 5_000);                  // two GitHub runner VMs, another org
    expect(takeSpawn(PAYING, 6_000).ok).toBe(false);
  });

  test('a create that started nothing gives its spawn back', () => {
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 1);
    expect(takeSpawn(PAYING, 10_000).ok).toBe(true);
    expect(takeSpawn(PAYING, 10_500).ok).toBe(false);
    returnSpawn(PAYING, 11_000);
    expect(takeSpawn(PAYING, 11_000).ok).toBe(true);
  });

  test('a restricted org also has runners.spawns_per_min_restricted; a paying org does not', () => {
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_RESTRICTED, 2);
    expect(takeSpawn(FREE, 20_000).ok).toBe(true);
    expect(takeSpawn(FREE, 21_000).ok).toBe(true);
    expect(takeSpawn(FREE, 22_000)).toEqual({ ok: false, retryAfterS: 58 });
    for (let i = 0; i < 5; i++) expect(takeSpawn(PAYING, 22_000).ok).toBe(true);
  });

  test('a budget of 0 refuses every create, with a minute to wait', () => {
    __setConfigValueForTest(K.RUNNERS_SPAWNS_PER_MIN_GLOBAL, 0);
    expect(takeSpawn(PAYING, 30_000)).toEqual({ ok: false, retryAfterS: 60 });
  });
});
