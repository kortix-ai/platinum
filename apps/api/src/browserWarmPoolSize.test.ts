// One org's warm pool size (config.ts browserWarmPoolSizeFor): browserWarmPoolSize in
// limits.org_overrides, 0..64 per bucket, in place of browsers.warm_pool_size (at most 8). An org that
// creates 50 browsers at once needs 26 or more ready for its median create to be a claim. The platform
// key stays every pool's switch: 0 there turns every pool off, whatever an org's own size says.
import { afterEach, expect, test } from 'bun:test';
import {
  __setConfigValueForTest, BROWSER_WARM_POOL_ORG_SIZE_MAX, browserWarmPoolEnabled, browserWarmPoolOrgs, browserWarmPoolSizeFor,
  patchOrgOverride, validateOrgOverrides,
} from './config';

afterEach(() => {
  __setConfigValueForTest('limits.org_overrides', undefined);
  __setConfigValueForTest('browsers.warm_pool_size', undefined);
});

test('an org\'s own size, else the platform\'s; clamped to 64; 0 is no pool for that org', () => {
  __setConfigValueForTest('browsers.warm_pool_size', 2);
  __setConfigValueForTest('limits.org_overrides', {
    burst: { browserWarmPool: true, browserWarmPoolSize: 26 },
    plain: { browserWarmPool: true },
    off: { browserWarmPool: true, browserWarmPoolSize: 0 },
    huge: { browserWarmPool: true, browserWarmPoolSize: 500 },
    sized: { browserWarmPoolSize: 12 },
  });
  expect(BROWSER_WARM_POOL_ORG_SIZE_MAX).toBe(64);
  expect(['burst', 'plain', 'off', 'huge', 'nobody'].map(browserWarmPoolSizeFor)).toEqual([26, 2, 0, 64, 2]);
  // The size alone grants nothing: the grant is browserWarmPool.
  expect(browserWarmPoolEnabled('sized')).toBe(false);
  expect(['burst', 'plain', 'off', 'huge'].map(browserWarmPoolEnabled)).toEqual([true, true, false, true]);
  expect(browserWarmPoolOrgs().sort()).toEqual(['burst', 'huge', 'plain']);
});

test('browsers.warm_pool_size 0 turns every pool off, an org\'s own size included', () => {
  __setConfigValueForTest('browsers.warm_pool_size', 0);
  __setConfigValueForTest('limits.org_overrides', { burst: { browserWarmPool: true, browserWarmPoolSize: 26 } });
  expect(browserWarmPoolSizeFor('burst')).toBe(0);
  expect(browserWarmPoolEnabled('burst')).toBe(false);
  expect(browserWarmPoolOrgs()).toEqual([]);
});

test('the stored map types it, and the admin PATCH takes only an integer from 0 to 64', async () => {
  expect(validateOrgOverrides({ o: { browserWarmPoolSize: 26 } })).toBeNull();
  // Stored above the maximum: kept (read as 64), so one value never drops every org's overrides.
  expect(validateOrgOverrides({ o: { browserWarmPoolSize: 500 } })).toBeNull();
  for (const bad of ['26', 2.5, -1, true, null]) expect(validateOrgOverrides({ o: { browserWarmPoolSize: bad } })).toContain('browserWarmPoolSize');
  for (const v of [65, 2.5, -1, '26', true, null]) {
    await expect(patchOrgOverride('org_x', { set: { browserWarmPoolSize: v } }, 'test')).rejects.toThrow('set.browserWarmPoolSize must be an integer from 0 to 64');
  }
});

// browserWarmPoolSizes: one org's size of single buckets (browserWarmPoolBucketSize; warmPool.test.ts reads them).
test('browserWarmPoolSizes: the admin PATCH takes only bucket names to an integer from 0 to 64', async () => {
  for (const v of [{ headless: 65 }, { headless: -1 }, { headless: 2.5 }, { chrome: 2 }, [1], 5, null]) {
    await expect(patchOrgOverride('org_x', { set: { browserWarmPoolSizes: v } }, 'test')).rejects.toThrow('set.browserWarmPoolSizes');
  }
  expect(validateOrgOverrides({ o: { browserWarmPoolSizes: { headless: 50, 'headless:US': 4, headful: 0 } } })).toBeNull();
});
