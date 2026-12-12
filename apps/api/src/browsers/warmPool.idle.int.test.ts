// Idle buckets and an org's own bucket sizes in the warm-pool keeper, against a REAL Postgres
// (browsers/warmPool.ts keepWarmPoolsOnce, noteClaims, bucketSize; config.ts browserWarmPoolBucketSize).
//
// Prod eu-west 2026-12-07: one org's 4 buckets of 32 held 127 running browsers for a benchmark that had
// created 3 browsers in the 17 hours since its last burst, and never a headful one. A bucket nobody claims
// from now keeps browsers.warm_pool_idle_floor; its next claim (a pooled row the keeper saw leave the pool
// with pool_key cleared) brings it back to its size, and the claim is kept in region_state for the next
// leader. A bucket the org sized by name (browserWarmPoolSizes) keeps that size for 48 h after its last
// claim in the region (or after the keeper first saw the size there).
//
// Run: DATABASE_URL=<migrated db> bun test src/browsers/warmPool.idle.int.test.ts
import { afterAll, beforeAll, beforeEach, expect } from 'bun:test';
import { __setConfigValueForTest } from '../config';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from '../test/factories';
import { __resetWarmPoolForTests, CLAIMS_KEY, keepWarmPoolsOnce, type PoolBucket } from './warmPool';

const pg = intPg(2);
const KEY = 'headless/idlebuckets';
let org = '';
let templateId = '';
let seq = 0;
const fills: string[] = [];
const retired: Array<{ id: string; why: string }> = [];
const deps = {
  keyFor: async (_o: string, b: PoolBucket) => (b.kind === 'headless' && !b.country ? KEY : null),
  admits: async () => true,
  // Never settles: a fill stays in flight, so a pass's count of started fills is exact.
  fill: (_o: string, b: PoolBucket) => { fills.push(b.kind); return new Promise<string>(() => {}); },
  // As retirePoolBrowser marks it: deleted, its key kept (only a claim clears the key).
  retire: async (_o: string, id: string, why: string) => {
    retired.push({ id, why });
    await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${id} AND deleted_at IS NULL`;
    return true;
  },
};
const CONFIG = ['flags.browsers_enabled', 'browsers.warm_pool_size', 'browsers.warm_pool_buckets', 'limits.org_overrides',
  'browsers.warm_pool_idle_minutes', 'browsers.warm_pool_idle_floor', 'browsers.warm_pool_ttl_minutes', 'browsers.warm_pool_fills'];

/** `n` ready pooled browsers of the org's headless pool, the oldest first. */
async function pooled(n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const sandboxId = await makeSandbox(pg, { orgId: org, templateId }, { state: 'running' });
    await pg`UPDATE sandboxes SET metadata = ${pg.json({ pool: true })} WHERE id = ${sandboxId}`;
    const id = `brw_IDLEBUCKETS${process.pid}X${seq++}`;
    await pg`INSERT INTO browsers (id, org_id, sandbox_id, pool_key, ready_at, chromium_answered_at, created_at, updated_at, idle_timeout_minutes)
             VALUES (${id}, ${org}, ${sandboxId}, ${KEY}, now() - ${`${100 - seq} seconds`}::interval,
                     now() - ${`${100 - seq} seconds`}::interval, now() - interval '2 minutes', now(), 0)`;
    ids.push(id);
  }
  return ids;
}
/** What a claim does to the row (warmPool.ts claimPooled): the key cleared, the browser the caller's. */
const claim = (id: string) => pg`UPDATE browsers SET pool_key = NULL, name = 'claimed' WHERE id = ${id}`;
/** The pool's ready browsers as old as at a pass `ms` later (their TTL counts from ready_at). */
const age = (ms: number) => pg`UPDATE browsers SET ready_at = ready_at + ${`${ms} milliseconds`}::interval
  WHERE org_id = ${org} AND pool_key IS NOT NULL AND deleted_at IS NULL`;
const live = async () => (await pg`SELECT id FROM browsers WHERE org_id = ${org} AND pool_key IS NOT NULL AND deleted_at IS NULL ORDER BY ready_at`).map((r) => r.id as string);
const MIN = 60_000;

beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  templateId = await makeTemplate(pg);
});
beforeEach(async () => {
  __resetWarmPoolForTests();
  fills.length = 0;
  retired.length = 0;
  __setConfigValueForTest('flags.browsers_enabled', true);
  __setConfigValueForTest('browsers.warm_pool_size', 4);
  __setConfigValueForTest('browsers.warm_pool_buckets', 'headless,headful');
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true } });
  __setConfigValueForTest('browsers.warm_pool_idle_minutes', 30);
  __setConfigValueForTest('browsers.warm_pool_idle_floor', 1);
  // Long enough that no pass below retires a browser for its age.
  __setConfigValueForTest('browsers.warm_pool_ttl_minutes', 240);
  __setConfigValueForTest('browsers.warm_pool_fills', 2);
  if (!DB_READY) return;
  await pg`UPDATE browsers SET deleted_at = now() WHERE org_id = ${org} AND pool_key IS NOT NULL AND deleted_at IS NULL`;
  await pg`DELETE FROM region_state WHERE key = ${CLAIMS_KEY}`;
});
afterAll(async () => {
  for (const k of CONFIG) __setConfigValueForTest(k, undefined);
  __resetWarmPoolForTests();
  if (DB_READY && org) {
    await pg`DELETE FROM region_state WHERE key = ${CLAIMS_KEY}`;
    await pg`DELETE FROM browsers WHERE org_id = ${org}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${org})`;
    await pg`DELETE FROM sandboxes WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
    await pg`DELETE FROM templates WHERE id = ${templateId}`;
  }
  await pg.end();
});

dbTest('a bucket nobody claims from keeps the floor: its oldest ready browsers go now, and none is filled', async () => {
  const ids = await pooled(4);
  const out = await keepWarmPoolsOnce(deps);
  // Before: a pool at its size of 4 kept all 4, whatever its claims.
  expect(out.retired).toEqual(ids.slice(0, 3));
  expect(new Set(retired.map((r) => r.why))).toEqual(new Set(['its bucket had no claim in browsers.warm_pool_idle_minutes']));
  expect(await live()).toEqual(ids.slice(3));
  expect(out.started).toBe(0);
});

dbTest('a claim brings the bucket back to its size at once, and the next leader keeps it there', async () => {
  const [only] = await pooled(1);
  const t0 = Date.now();
  expect((await keepWarmPoolsOnce(deps, t0)).started).toBe(0);
  // A create claims the one it kept, on any control plane of the region.
  await claim(only);
  const out = await keepWarmPoolsOnce(deps, t0 + 3_000);
  // Back to 4: 4 to fill, 2 at once (browsers.warm_pool_fills).
  expect(out.started).toBe(2);
  expect(out.retired).toEqual([]);
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${CLAIMS_KEY}`;
  expect(row?.value?.claims?.[`${org} headless`]).toBe(t0 + 3_000);
  // A new leader (or a restart) reads it: still at its size, not the floor (which would start 1).
  __resetWarmPoolForTests();
  expect((await keepWarmPoolsOnce(deps, t0 + 6_000)).started).toBe(2);
  // Past the idle time with no claim since: the floor again.
  __resetWarmPoolForTests();
  const ids = await pooled(3);
  const later = await keepWarmPoolsOnce(deps, t0 + 3_000 + 31 * MIN);
  expect(later.retired).toEqual(ids.slice(0, 2));
  expect(later.started).toBe(0);
});

dbTest('a retired pooled browser, or one deleted, is no claim', async () => {
  const ids = await pooled(2);
  expect((await keepWarmPoolsOnce(deps)).retired).toEqual(ids.slice(0, 1));
  // Gone from the pool without a claim: its key kept, deleted.
  await pg`UPDATE browsers SET deleted_at = now() WHERE id = ${ids[1]}`;
  const out = await keepWarmPoolsOnce(deps);
  // Still idle: one fill to the floor of 1, not 2 toward its size of 4.
  expect(out.started).toBe(1);
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${CLAIMS_KEY}`;
  expect(row?.value?.claims ?? {}).toEqual({});
});

dbTest('a named bucket\'s hold runs from its naming when its last claim is older, and an old mark is never pruned while it is named', async () => {
  const t0 = Date.now();
  // A claim 50 h ago, on record; the bucket named now: held from now, not at the floor at once.
  await pg`INSERT INTO region_state (key, value) VALUES (${CLAIMS_KEY}, ${pg.json({ claims: { [`${org} headless`]: t0 - 50 * 60 * MIN } })})
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true, browserWarmPoolSizes: { headless: 3, headful: 0 } } });
  const ids = await pooled(3);
  expect((await keepWarmPoolsOnce(deps, t0)).retired).toEqual([]);
  // 73 h on, past the claims' keep time, the row is saved again (another bucket named; the old claim is
  // pruned): the mark stays, so after a restart the bucket is still past its hold (the floor), not held
  // for another 48 h.
  __resetWarmPoolForTests();
  await age(73 * 60 * MIN);
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true, browserWarmPoolSizes: { headless: 3, headful: 1 } } });
  const late = await keepWarmPoolsOnce(deps, t0 + 73 * 60 * MIN);
  expect(late.retired).toEqual(ids.slice(0, 2));
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${CLAIMS_KEY}`;
  expect(row?.value?.claims ?? {}).toEqual({});
  expect(row?.value?.named).toEqual({ [`${org} headless`]: t0, [`${org} headful`]: t0 + 73 * 60 * MIN });
  __resetWarmPoolForTests();
  const again = await keepWarmPoolsOnce(deps, t0 + 73 * 60 * MIN + 3_000);
  expect(again.started).toBe(0);
  // Unnamed, its mark goes; named again, a new hold starts.
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true } });
  await keepWarmPoolsOnce(deps, t0 + 74 * 60 * MIN);
  const [row2] = await pg`SELECT value FROM region_state WHERE key = ${CLAIMS_KEY}`;
  expect(row2?.value?.named ?? {}).toEqual({});
});

dbTest('a bucket the org sized by name keeps its size for 48 h unclaimed, then the floor; one it sized 0 is drained', async () => {
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true, browserWarmPoolSizes: { headless: 3, headful: 0 } } });
  const ids = await pooled(3);
  const t0 = Date.now();
  // Never claimed here: held from the pass that first sees it sized (an unnamed bucket would keep 1).
  const out = await keepWarmPoolsOnce(deps, t0);
  expect(out.retired).toEqual([]);
  expect(await live()).toEqual(ids);
  // headful is 0 for this org: no fill of it, whatever browsers.warm_pool_size says.
  expect(fills).toEqual([]);
  // The mark is kept for the next leader.
  const [row] = await pg`SELECT value FROM region_state WHERE key = ${CLAIMS_KEY}`;
  expect(row?.value?.named?.[`${org} headless`]).toBe(t0);
  // A size raised by name fills to it at once, claimed from or not.
  __setConfigValueForTest('limits.org_overrides', { [org]: { browserWarmPool: true, browserWarmPoolSizes: { headless: 6, headful: 0 } } });
  expect((await keepWarmPoolsOnce(deps, t0 + 3_000)).started).toBe(2);
  expect(fills).toEqual(['headless', 'headless']);
  // A new leader, 47 h on: still held (the burst it is sized for comes hours apart).
  __resetWarmPoolForTests();
  await age(47 * 60 * MIN);
  expect((await keepWarmPoolsOnce(deps, t0 + 47 * 60 * MIN)).retired).toEqual([]);
  // 49 h with no claim in this region: the org no longer creates here, so the floor.
  __resetWarmPoolForTests();
  await age(2 * 60 * MIN);
  const late = await keepWarmPoolsOnce(deps, t0 + 49 * 60 * MIN);
  expect(late.retired).toEqual(ids.slice(0, 2));
});

dbTest('browsers.warm_pool_idle_minutes 0: no bucket shrinks', async () => {
  __setConfigValueForTest('browsers.warm_pool_idle_minutes', 0);
  const ids = await pooled(4);
  const out = await keepWarmPoolsOnce(deps);
  expect(out.retired).toEqual([]);
  expect(await live()).toEqual(ids);
});
