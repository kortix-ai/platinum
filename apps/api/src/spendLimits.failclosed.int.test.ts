// A spend cap must never fail OPEN because its spend could not be read, and
// the read behind GET /v1/billing/limits must not be a month-long aggregate.
//
// PROD 2026-10-28: for the founder's org the month-to-date aggregate took 135 s
// (866k usage segments + 93k raw rows, EXPLAIN ANALYZE, read-only), so
// GET /v1/billing/limits answered 503 at the 30 s statement timeout every time,
// and refreshOrgOverLimit / setUsageLimits caught that timeout as spend = 0: a
// fresh `over: false` for exactly the heaviest orgs.
//
// Both are asserted against real rows. The failed read is a real one: the
// usage table is renamed away (this file's database is its own slot in CI) or
// locked by another session, never a stubbed function.
//
// Run: `bun test src/spendLimits.failclosed.int.test.ts`
import { expect, afterAll, afterEach } from 'bun:test';
import { dbTest, intPg } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { setConfig, resetConfig, K } from './config';
import { ulid } from 'ulid';

const pg = intPg(3);
const ORGS: string[] = [];
afterEach(async () => {
  await pg`ALTER TABLE IF EXISTS billing_events_away RENAME TO billing_events`.catch(() => {});
  await resetConfig(K.BILLING_WRITE_MODE, 'test').catch(() => {});
});
afterAll(async () => {
  for (const o of ORGS) {
    await pg`DELETE FROM billing_events WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${o}`;
    await pg`DELETE FROM billing_usage_period_user WHERE org_id = ${o}`;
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
    VALUES (${'bill_' + ulid()}, ${orgId}, ${'sbx_fc_' + ulid()}, ${userId},
            'sandbox.uptime', 'cpu', NULL, ${micros}, 1, now())`;
}

async function shipped(orgId: string, periodStartMs: number, micros: number) {
  await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, volume_accrued_micros)
           VALUES (${orgId}, ${new Date(periodStartMs).toISOString()}::timestamptz, ${micros}, 0)`;
}

/** The month-to-date aggregate fails while `fn` runs: its table is gone. */
async function withoutUsageTable<T>(fn: () => Promise<T>): Promise<T> {
  await pg`ALTER TABLE billing_events RENAME TO billing_events_away`;
  try {
    return await fn();
  } finally {
    await pg`ALTER TABLE billing_events_away RENAME TO billing_events`;
  }
}

dbTest('a spend read that fails keeps an over-limit verdict; it is never spend = 0', async () => {
  const { setUsageLimits, refreshOrgOverLimit, evaluateSpendLimits, isOverLimit, __gateEntry, __resetSpendGate } = await import('./spendLimits');
  __resetSpendGate();
  const o = await org();
  await setUsageLimits(o, 1_000, null);
  await usage(o, 5_000);
  await evaluateSpendLimits([o], { notify: false });
  expect(isOverLimit(o)).toBe(true);
  const before = __gateEntry(o)!;

  // The refresh a PUT /limits or a member-cap change runs, with the read failing.
  await withoutUsageTable(() => refreshOrgOverLimit(o));
  expect(isOverLimit(o)).toBe(true);
  expect(__gateEntry(o)!.over).toBe(true);
  expect(__gateEntry(o)!.at).toBeGreaterThanOrEqual(before.at);

  // The sweep's read failing too: still over.
  await withoutUsageTable(() => evaluateSpendLimits([o], { notify: false }));
  expect(isOverLimit(o)).toBe(true);

  // A LOWER limit with the read failing: what was known (5,000 µ$ spent) is over it.
  await withoutUsageTable(() => setUsageLimits(o, 2_000, null));
  expect(isOverLimit(o)).toBe(true);
});

dbTest('a cold process with no verdict blocks on the global period row when the local read fails', async () => {
  const { refreshOrgOverLimit, setUsageLimits, isOverLimit, __gateEntry, __resetSpendGate, monthStartMs } = await import('./spendLimits');
  const o = await org();
  await setUsageLimits(o, 1_000_000, null);
  await shipped(o, monthStartMs(), 3_000_000);   // $3 settled into the global row
  __resetSpendGate();                            // a process that never computed a verdict
  await withoutUsageTable(() => refreshOrgOverLimit(o));
  expect(__gateEntry(o)?.over).toBe(true);
  expect(isOverLimit(o)).toBe(true);

  // Nothing known at all (no verdict, nothing shipped): nothing invented either.
  const p = await org();
  await setUsageLimits(p, 1_000_000, null);
  __resetSpendGate();
  await withoutUsageTable(() => refreshOrgOverLimit(p));
  expect(__gateEntry(p)).toBeUndefined();
});

dbTest('GET /limits answers from the global row at once while the month-long aggregate is slow', async () => {
  const { getUsageLimits, orgPeriodSpendMicros, monthStartMs } = await import('./spendLimits');
  const { __resetLocalSpendCache } = await import('./spendLocalCache');
  // 'dual' (prod runs 'accumulators', which also needs the compact-read cutover): the global row is the record.
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'test');
  __resetLocalSpendCache();
  const o = await org();
  await shipped(o, monthStartMs(), 4_000_000);
  await usage(o, 6_000_000);   // this region's rows say more: the guard wins once read

  // Another session holds the usage table: the local aggregate cannot run.
  const holder = intPg(1);
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const held = holder.begin(async (tx) => {
    await tx`LOCK TABLE billing_events IN ACCESS EXCLUSIVE MODE`;
    await released;
  });
  try {
    await Bun.sleep(100);
    const t0 = performance.now();
    const l = await getUsageLimits(o);
    const ms = performance.now() - t0;
    expect(l.periodSpendMicros).toBe(4_000_000);
    expect(ms).toBeLessThan(2_500);
  } finally {
    release();
    await held;
    await holder.end();
  }
  // The background read lands; the next answer has the guard.
  let spend = 0;
  for (let i = 0; i < 50 && spend !== 6_000_000; i++) {
    spend = (await getUsageLimits(o)).periodSpendMicros;
    if (spend !== 6_000_000) await Bun.sleep(100);
  }
  expect(spend).toBe(6_000_000);
  expect(await orgPeriodSpendMicros(o, monthStartMs())).toBe(6_000_000);
});

dbTest('under events the local rows are the record and are read exactly, every time', async () => {
  const { getUsageLimits } = await import('./spendLimits');
  const o = await org();
  await usage(o, 1_000);
  expect((await getUsageLimits(o)).periodSpendMicros).toBe(1_000);
  await usage(o, 2_000);
  expect((await getUsageLimits(o)).periodSpendMicros).toBe(3_000);
});

dbTest('a member cap keeps its over verdict when the spend read fails', async () => {
  const { setUserLimit, refreshUserOverLimit, isUserOverLimit, __resetUserSpendGate } = await import('./userSpendLimits');
  __resetUserSpendGate();
  const o = await org();
  const u = `usr_fc_${ulid()}`;
  await usage(o, 5_000, u);
  await setUserLimit(o, u, 1_000);
  expect(isUserOverLimit(o, u)).toBe(true);
  await withoutUsageTable(() => refreshUserOverLimit(o, u));
  expect(isUserOverLimit(o, u)).toBe(true);
});
