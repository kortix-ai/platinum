// The spend guard's month-to-date read runs on its own one-connection client
// (spendGuardReadDb.ts), never on the request pool, the shared background lane
// or the billing loops' client, whatever pool the caller holds.
//
// PROD 2026-12-09 14:16 UTC (CP journal): a connection of the shared
// background lane was 7,752 ms into this read, waiting on IO/AioIoCompletion,
// when a browser read queued behind it on the same connection was hedged at
// 5 s; the status page's `select 1` took 6.1 s that minute and the day went
// yellow. Over the 24 h before, the read logged 114 times past 1 s on the
// request pool "outside any request" (the leader's spend-limit sweep, p50
// 4.8 s; the background lane came on at 13:04) and the hedge sent it a second
// time 44 times.
//
// Asserted on the real path: another session locks the usage table, so the
// guard's read waits where pg_stat_activity shows which client sent it.
//
// Run: `bun test src/spendGuardReadPool.int.test.ts`
import { expect, afterAll, afterEach } from 'bun:test';
import { dbTest, intPg } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { setConfig, resetConfig, K } from './config';
import { ulid } from 'ulid';

const pg = intPg(3);
const ORGS: string[] = [];
afterEach(async () => {
  await resetConfig(K.BILLING_WRITE_MODE, 'test').catch(() => {});
});
afterAll(async () => {
  for (const o of ORGS) {
    await pg`DELETE FROM user_spend_limits WHERE org_id = ${o}`.catch(() => {});
    await pg`DELETE FROM billing_events WHERE org_id = ${o}`;
    await cleanupOrg(pg, o).catch(() => {});
  }
  await pg.end();
});

async function org(): Promise<string> {
  const o = await makeOrg(pg);
  ORGS.push(o);
  await makeCreditAccount(pg, o, 0);
  return o;
}

async function usage(orgId: string, micros: number, userId: string | null = null) {
  await pg`INSERT INTO billing_events
    (id, org_id, sandbox_id, user_id, event_type, size_class, storage_tier, quantity, unit_price_micros, ts)
    VALUES (${'bill_' + ulid()}, ${orgId}, ${'sbx_gp_' + ulid()}, ${userId},
            'sandbox.uptime', 'cpu', NULL, ${micros}, 1, now())`;
}

/**
 * Runs `start` while another session holds billing_events, and returns the
 * application_name of every backend left waiting on that lock with a query
 * that matches `like`. This file's database is its own slot in CI, so nothing
 * else sends these statements here.
 */
async function waitingClients(like: string, start: () => Promise<unknown>): Promise<string[]> {
  const holder = intPg(1);
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => { locked = r; });
  const held = holder.begin(async (tx) => {
    await tx`LOCK TABLE billing_events IN ACCESS EXCLUSIVE MODE`;
    locked();
    await released;
  });
  try {
    await isLocked;
    await start();
    let apps: string[] = [];
    for (let i = 0; i < 50 && apps.length === 0; i++) {
      const rows = await pg`
        SELECT application_name FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${like}`;
      apps = rows.map((r: any) => String(r.application_name));
      if (apps.length === 0) await Bun.sleep(100);
    }
    return apps;
  } finally {
    release();
    await held;
    await holder.end();
  }
}

dbTest('the org guard read of the sweep and of GET /limits runs on the spend guard client, not the request pool', async () => {
  const { setUsageLimits, evaluateSpendLimits, getUsageLimits } = await import('./spendLimits');
  const { __resetLocalSpendCache } = await import('./spendLocalCache');
  // 'dual' (prod runs 'accumulators'): the local sum is only a guard, read in the background.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const o = await org();
  await usage(o, 6_000);
  await setUsageLimits(o, 1_000_000_000, null);

  // The leader's sweep: evaluateSpendLimits() with no executor is the request pool.
  __resetLocalSpendCache();
  const sweep = await waitingClients('%SUM(quantity) AS units%', () => evaluateSpendLimits([o], { notify: false }));
  expect(sweep.length).toBeGreaterThan(0);
  for (const app of sweep) expect(app).toStartWith('platinum-cp-spendguard-');

  // GET /v1/billing/limits: answered within its budget, the read left on the guard's client.
  __resetLocalSpendCache();
  const route = await waitingClients('%SUM(quantity) AS units%', () => getUsageLimits(o));
  expect(route.length).toBeGreaterThan(0);
  for (const app of route) expect(app).toStartWith('platinum-cp-spendguard-');
});

dbTest('the member guard read runs on the spend guard client, not the request pool', async () => {
  const { setUserLimit, getUserLimit } = await import('./userSpendLimits');
  const { __resetLocalSpendCache } = await import('./spendLocalCache');
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  const o = await org();
  const u = `usr_gp_${ulid()}`;
  await usage(o, 6_000, u);
  await setUserLimit(o, u, 1_000_000_000);

  __resetLocalSpendCache();
  // getUserSpendMicros; its user_id predicate is past pg_stat_activity's 1 kB of query text.
  const apps = await waitingClients('%SELECT COALESCE(SUM((CASE%', () => getUserLimit(o, u));
  expect(apps.length).toBeGreaterThan(0);
  for (const app of apps) expect(app).toStartWith('platinum-cp-spendguard-');
});
