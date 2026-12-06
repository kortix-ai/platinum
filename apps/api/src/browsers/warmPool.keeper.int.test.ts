// The warm-pool keeper's fill budget, against a REAL Postgres (browsers/warmPool.ts keepWarmPoolsOnce).
//
// One pass starts the fills a granted org's pools need, at most browsers.warm_pool_fills of the org's at
// once (2 unless set) and never more than max(6, that) in all. The fills here never finish, so every one
// a pass starts stays in flight, and the next pass starts none past the budget.
//
// Run: DATABASE_URL=<migrated db> bun test src/browsers/warmPool.keeper.int.test.ts
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { __setConfigValueForTest } from '../config';
import { __resetWarmPoolForTests, keepWarmPoolsOnce, type PoolBucket } from './warmPool';

const ORG = 'org_keeperfills0000000000000';
const started: string[] = [];
const deps = {
  keyFor: async (_o: string, b: PoolBucket) => `${b.kind}/keeperfills`,
  admits: async () => true,
  // Never settles: the fill stays in flight for the rest of the test.
  fill: (orgId: string, b: PoolBucket) => { started.push(`${orgId} ${b.kind}`); return new Promise<string>(() => {}); },
  retire: async () => true,
};

beforeEach(() => {
  __resetWarmPoolForTests();
  started.length = 0;
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('browsers.warm_pool_size', 8);
  __setConfigValueForTest('browsers.warm_pool_buckets', 'headless');
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { browserWarmPool: true } });
});
afterEach(() => {
  for (const k of ['flags.browsers_enabled', 'browsers.warm_pool_size', 'browsers.warm_pool_buckets', 'limits.org_overrides', 'browsers.warm_pool_fills']) __setConfigValueForTest(k, undefined);
  __resetWarmPoolForTests();
});

test('an empty pool of 8 gets 2 fills at once by default, and no more while they run', async () => {
  expect((await keepWarmPoolsOnce(deps)).started).toBe(2);
  expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
  expect(started).toEqual([`${ORG} headless`, `${ORG} headless`]);
});

test('browsers.warm_pool_fills raises what one org fills at once', async () => {
  __setConfigValueForTest('browsers.warm_pool_fills', 6);
  expect((await keepWarmPoolsOnce(deps)).started).toBe(6);
  expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
});

test('never more fills than the pool needs, whatever the budget', async () => {
  __setConfigValueForTest('browsers.warm_pool_fills', 8);
  __setConfigValueForTest('browsers.warm_pool_size', 3);
  expect((await keepWarmPoolsOnce(deps)).started).toBe(3);
});
