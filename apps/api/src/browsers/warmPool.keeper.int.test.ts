// The warm-pool keeper's fill budget, against a REAL Postgres (browsers/warmPool.ts keepWarmPoolsOnce).
//
// One pass starts the fills a granted org's pools need, at most browsers.warm_pool_fills of the org's at
// once (2 unless set) and never more than max(6, that) in all. The fills here never finish, so every one
// a pass starts stays in flight, and the next pass starts none past the budget.
//
// Run: DATABASE_URL=<migrated db> bun test src/browsers/warmPool.keeper.int.test.ts
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { __setConfigValueForTest } from '../config';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeHost, cleanupOrg } from '../test/factories';
import { __resetWarmPoolForTests, keepWarmPoolsOnce, type PoolBucket } from './warmPool';

const ORG = 'org_keeperfills0000000000000';
const started: string[] = [];
const deps = {
  keyFor: async (_o: string, b: PoolBucket) => `${b.kind}/keeperfills`,
  admits: async () => true,
  // Never settles: the fill stays in flight for the rest of the test.
  fill: (orgId: string, b: PoolBucket) => { started.push(`${orgId} ${b.kind}`); return new Promise<string>(() => {}); },
  retire: async (_o: string, id: string) => { retiredIds.push(id); return true; },
};
const retiredIds: string[] = [];

beforeEach(() => {
  __resetWarmPoolForTests();
  started.length = 0;
  retiredIds.length = 0;
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('browsers.warm_pool_size', 8);
  __setConfigValueForTest('browsers.warm_pool_buckets', 'headless');
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { browserWarmPool: true } });
  // The fill budget here, not idle buckets (warmPool.idle.int.test.ts): no bucket shrinks.
  __setConfigValueForTest('browsers.warm_pool_idle_minutes', 0);
});
afterEach(() => {
  for (const k of ['flags.browsers_enabled', 'browsers.warm_pool_size', 'browsers.warm_pool_buckets', 'limits.org_overrides', 'browsers.warm_pool_fills', 'browsers.warm_pool_idle_minutes']) __setConfigValueForTest(k, undefined);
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

// limits.org_overrides[org].browserWarmPoolSize: an org that creates in bursts holds more than the
// platform's size (at most 8); its fills stay bounded by browsers.warm_pool_fills.
test('an org\'s own size above the platform\'s fills past it, still browsers.warm_pool_fills at once', async () => {
  __setConfigValueForTest('browsers.warm_pool_size', 2);
  __setConfigValueForTest('browsers.warm_pool_fills', 8);
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { browserWarmPool: true, browserWarmPoolSize: 30 } });
  expect((await keepWarmPoolsOnce(deps)).started).toBe(8);
  expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
  // Its own size 0: no pool for it, whatever the platform's.
  __resetWarmPoolForTests();
  started.length = 0;
  __setConfigValueForTest('limits.org_overrides', { [ORG]: { browserWarmPool: true, browserWarmPoolSize: 0 } });
  expect((await keepWarmPoolsOnce(deps)).started).toBe(0);
});

// A size lowered gives back the pooled browsers above it at once (excessRows), oldest first, rather than
// at their TTL: an org's 40 do not sit there for 20 minutes after it is set to 4.
const pg = intPg(2);
let realOrg = '';
let realTemplate = '';
// The region's room (poolCapacity.ts): one ready host with room for every fill here.
let roomHost = '';
beforeAll(async () => {
  if (!DB_READY) return;
  roomHost = await makeHost(pg, { state: 'ready' });
  await pg`UPDATE hosts SET cpu_total = 1000, ram_total_mb = 4000000, disk_total_gb = 100000 WHERE id = ${roomHost}`;
});
afterAll(async () => {
  if (DB_READY && roomHost) await pg`DELETE FROM hosts WHERE id = ${roomHost}`;
  if (DB_READY && realOrg) {
    await pg`DELETE FROM browser_events WHERE org_id = ${realOrg}`;
    await pg`DELETE FROM browsers WHERE org_id = ${realOrg}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${realOrg})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${realOrg}`;
    await cleanupOrg(pg, realOrg);
    if (realTemplate) await pg`DELETE FROM templates WHERE id = ${realTemplate}`;
  }
  await pg.end();
});
dbTest('a pool above its org\'s size gives back its oldest ready browsers in one pass', async () => {
  // A run cut short leaves its rows: this test's own, by their prefix.
  await pg`DELETE FROM browsers WHERE id LIKE 'brw_keeperexcess_%'`;
  realOrg = await makeOrg(pg);
  const templateId = realTemplate = await makeTemplate(pg);
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const sandboxId = await makeSandbox(pg, { orgId: realOrg, templateId }, { state: 'running' });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true })} WHERE id = ${sandboxId}`;
    const id = `brw_keeperexcess_${process.pid}_${i}`;
    await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes)
             VALUES (${id}, ${realOrg}, ${sandboxId}, 'headless/keeperfills', now() - ${`${60 - i} seconds`}::interval,
                     now() - ${`${60 - i} seconds`}::interval, now() - interval '2 minutes', now(), 0)`;
    ids.push(id);
  }
  __setConfigValueForTest('limits.org_overrides', { [realOrg]: { browserWarmPool: true, browserWarmPoolSize: 1 } });
  const r = await keepWarmPoolsOnce(deps);
  // Other orgs' pooled rows in this database are the keeper's too: only this org's are looked at.
  expect(retiredIds.filter((x) => ids.includes(x))).toEqual(ids.slice(0, 3));
  expect(r.retired.filter((x) => ids.includes(x))).toEqual(ids.slice(0, 3));
  expect(r.started).toBe(0);
});
