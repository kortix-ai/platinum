// One org's warm-pool fallback floor (config.ts browserWarmPoolFallbackFloorFor): the pooled browsers of each of
// its buckets kept off its preferred hosts (preferHosts.ts wantsFloorFill). limits.org_overrides[org]
// .browserWarmPoolFallbackFloor, 0..64, in place of browsers.warm_pool_fallback_floor, whose maximum is 64 too:
// a 50-browser bucket of an org with one preferred host held ~49 there (Prod us-east 2026-12-09), and a floor
// of at most 8 could not keep more than 8 of them off it.
import { afterEach, expect, test } from 'bun:test';
import {
  __setConfigValueForTest, BROWSER_WARM_POOL_ORG_SIZE_MAX, REGISTRY, browserWarmPoolFallbackFloorFor, configValidationError,
  patchOrgOverride, validateOrgOverrides,
} from '../config';

afterEach(() => {
  __setConfigValueForTest('limits.org_overrides', undefined);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', undefined);
});

test('an org\'s own floor, else the platform\'s (1 unset); clamped to 64; 0 is no floor for that org', () => {
  __setConfigValueForTest('limits.org_overrides', {
    burst: { browserWarmPoolFallbackFloor: 25 },
    off: { browserWarmPoolFallbackFloor: 0 },
    huge: { browserWarmPoolFallbackFloor: 500 },
    plain: { browserWarmPool: true },
  });
  expect(['burst', 'off', 'huge', 'plain', 'nobody'].map(browserWarmPoolFallbackFloorFor)).toEqual([25, 0, 64, 1, 1]);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 3);
  expect(['burst', 'off', 'plain', 'nobody'].map(browserWarmPoolFallbackFloorFor)).toEqual([25, 0, 3, 3]);
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 0);
  expect(['burst', 'plain'].map(browserWarmPoolFallbackFloorFor)).toEqual([25, 0]);
});

test('the global key takes a floor up to the largest bucket (64), and no more', () => {
  const def = REGISTRY['browsers.warm_pool_fallback_floor']!;
  expect(BROWSER_WARM_POOL_ORG_SIZE_MAX).toBe(64);
  expect(def.max).toBe(BROWSER_WARM_POOL_ORG_SIZE_MAX);
  for (const v of [0, 1, 8, 25, 64]) expect(configValidationError(def, v), String(v)).toBeNull();
  for (const v of [65, -1, 2.5]) expect(configValidationError(def, v), String(v)).not.toBeNull();
  __setConfigValueForTest('browsers.warm_pool_fallback_floor', 25);
  expect(browserWarmPoolFallbackFloorFor('nobody')).toBe(25);
});

test('the stored map types it, and the admin PATCH takes only an integer from 0 to 64', async () => {
  expect(validateOrgOverrides({ o: { browserWarmPoolFallbackFloor: 25 } })).toBeNull();
  expect(validateOrgOverrides({ o: { browserWarmPoolFallbackFloor: 0 } })).toBeNull();
  // Stored above the maximum: kept (read as 64), so one value never drops every org's overrides.
  expect(validateOrgOverrides({ o: { browserWarmPoolFallbackFloor: 500 } })).toBeNull();
  for (const bad of ['25', 2.5, -1, true, null]) {
    expect(validateOrgOverrides({ o: { browserWarmPoolFallbackFloor: bad } })).toContain('browserWarmPoolFallbackFloor');
  }
  for (const v of [65, 2.5, -1, '25', true, null]) {
    await expect(patchOrgOverride('org_x', { set: { browserWarmPoolFallbackFloor: v } }, 'test'))
      .rejects.toThrow('set.browserWarmPoolFallbackFloor must be an integer from 0 to 64');
  }
});
