import { afterAll, expect } from 'bun:test';
import postgres from 'postgres';
import { getOrgUsage, getOrgUsageBySandbox, getOrgUsageSeries, getSandboxUsage, getUserSpendMicros } from './billing';
import { settleRequestBucket, type RequestBatch } from './requestMeter';
import { getUserLimitsBulk } from './userSpendLimits';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeCreditAccount, makeOrg } from './test/factories';

const pg = DB_READY ? intPg() : null;
const made: string[] = [];
afterAll(async () => { for (const org of made) await cleanupOrg(pg!, org); await pg?.end(); });
const hour = new Date().toISOString().slice(0, 13) + ':00:00.000Z';

dbTest('events, dual and accumulator-only agree across org, sandbox, chart, user-limit and financial views without dual counting', async () => {
  for (const [name, rows, accumulators] of [['events', true, false], ['dual', true, true], ['accumulators', false, true]] as const) {
    const org = await makeOrg(pg!); made.push(org); await makeCreditAccount(pg!, org, 1_000_000);
    const sandbox = `sbx_view_${name}_${process.pid}`;
    const user = `user_view_${name}`;
    const b: RequestBatch = { id: `req_view_${name}_${process.pid}`, sandbox_id: sandbox, org_id: org, user_id: user,
      ts: hour, from: 0, quantity: 4, unit: 9, rows_enabled: rows, accumulators, enforced: true };
    expect(await settleRequestBucket(b)).toBe(4);
    const since = Date.now() - 3_600_000;
    const usage = await getOrgUsage(org, since);
    const sandboxUsage = await getSandboxUsage(org, sandbox, since);
    const bySandbox = await getOrgUsageBySandbox(org, since);
    const series = await getOrgUsageSeries(org, since, 'hour');
    const userSpend = await getUserSpendMicros(org, user, since);
    const bulk = await getUserLimitsBulk(org);
    const [financial] = await pg!`SELECT
      (SELECT COALESCE(sum(amount_micros), 0)::bigint FROM credit_ledger WHERE org_id = ${org} AND type = 'usage') AS ledger,
      (SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}) AS balance,
      (SELECT COALESCE(sum(accrued_micros),0)::numeric FROM billing_usage_period_org WHERE org_id = ${org}) AS accrued`;
    expect(usage.by_event['sandbox.requests/requests']).toMatchObject({ units: 4, micros: 36 });
    expect(usage.total_micros).toBe(36);
    expect(sandboxUsage.requests).toBe(4);
    expect(sandboxUsage.cost_breakdown_usd.requests).toBeCloseTo(36 / 1_000_000, 9);
    expect(bySandbox.by_sandbox).toHaveLength(1);
    expect(bySandbox.by_sandbox[0]).toMatchObject({ sandbox_id: sandbox, requests: 4 });
    expect(series.points.reduce((n: number, p: any) => n + p.requests, 0)).toBe(4);
    expect(userSpend).toBe(36);
    expect(bulk.byUser.get(user)?.periodSpendMicros).toBe(36);
    expect({ ledger: Number(financial.ledger), balance: Number(financial.balance), accrued: Number(financial.accrued) })
      .toEqual({ ledger: -36, balance: 999_964, accrued: accumulators ? 36 : 0 });
  }
});

dbTest('a bounded sandbox breakdown states when lower-cost rows were omitted', async () => {
  const org = await makeOrg(pg!); made.push(org);
  const older: RequestBatch = { id: `req_view_limit_a_${process.pid}`, sandbox_id: `sbx_view_limit_a_${process.pid}`,
    org_id: org, user_id: null, ts: hour, from: 0, quantity: 1, unit: 9, rows_enabled: true, accumulators: false, enforced: false };
  const newer: RequestBatch = { ...older, id: `req_view_limit_b_${process.pid}`, sandbox_id: `sbx_view_limit_b_${process.pid}`, quantity: 2 };
  expect(await settleRequestBucket(older)).toBe(1);
  expect(await settleRequestBucket(newer)).toBe(2);
  const result = await getOrgUsageBySandbox(org, Date.now() - 3_600_000, 1);
  expect(result).toMatchObject({ truncated: true });
  expect(result.by_sandbox).toHaveLength(1);
  expect(result.by_sandbox[0]).toMatchObject({ sandbox_id: newer.sandbox_id, requests: 2 });
  const complete = await getOrgUsageBySandbox(org, Date.now() - 3_600_000, 2);
  expect(complete).toMatchObject({ truncated: false });
  expect(complete.by_sandbox).toHaveLength(2);
});
