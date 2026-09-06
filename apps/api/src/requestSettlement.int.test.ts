import { expect, afterAll, beforeAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { setConfig, K } from './config';
import { bumpRequests, flushRequestUsage, pendingRequests, settleRequestBucket } from './requestMeter';
import { RequestJournal, requestJournal, type RequestBucket } from './requestJournal';
import { getOrgUsage, getSandboxUsage, getOrgUsageBySandbox, getOrgUsageSeries, getUserSpendMicros } from './billing';

const dir = mkdtempSync(join(tmpdir(), 'request-settlement-test-'));
process.env.PT_REQUEST_METER_PATH = join(dir, 'journal.sqlite');
const pg = intPg();
let org = '';
const sbx = `sbx_${ulid()}`; // Usage must survive hard resource deletion.
const bucket = (overrides: Partial<RequestBucket> = {}): RequestBucket => ({
  id: `req_${ulid()}`, sandbox_id: sbx, org_id: org, user_id: null,
  ts: new Date().toISOString().slice(0, 13) + ':00:00.000Z', unit: 7,
  rows_enabled: 1, accumulators: 1, quantity: 3, acknowledged: 0, ...overrides,
});
const balance = async () => Number((await pg`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`)[0]?.balance_micros ?? 0);
beforeAll(async () => {
  if (!DB_READY) return;
  org = await makeOrg(pg);
  await setConfig(K.BILLING_WRITE_MODE, 'dual', 'request-settlement-test');
  await setConfig(K.REQUESTS_PRICE, 7, 'request-settlement-test');
  await setConfig(K.BILLING_ENFORCED, true, 'request-settlement-test');
  await setConfig(K.ENFORCE_ORG_ALLOWLIST, [org], 'request-settlement-test');
});
afterAll(async () => {
  if (DB_READY) {
    await setConfig(K.BILLING_WRITE_MODE, 'events', 'request-settlement-test');
    await setConfig(K.REQUESTS_PRICE, 0, 'request-settlement-test');
    await setConfig(K.BILLING_ENFORCED, false, 'request-settlement-test');
    await setConfig(K.ENFORCE_ORG_ALLOWLIST, [], 'request-settlement-test');
    await cleanupOrg(pg, org);
  }
  await pg.end();
  requestJournal().close();
  rmSync(dir, { recursive: true, force: true });
});

dbTest('concurrent flushers and post-COMMIT replay charge one delta exactly once', async () => {
  const b = bucket();
  const before = await balance();
  const deltas = await Promise.all([settleRequestBucket(b), settleRequestBucket(b), settleRequestBucket(b)]);
  expect(deltas.reduce((a, n) => a + n, 0)).toBe(3);
  expect(await balance()).toBe(before - 21);
  expect(await settleRequestBucket(b)).toBe(0);
  expect(await settleRequestBucket({ ...b, quantity: 5 })).toBe(2);
  expect(await balance()).toBe(before - 35);
  const [acc] = await pg`SELECT accrued_micros, debited_micros FROM billing_usage_period_org WHERE org_id = ${org}`;
  expect(Number(acc.accrued_micros)).toBe(35);
  expect(Number(acc.debited_micros)).toBe(35);
});

dbTest('ledger failure rolls back receipt, rows, accrual and balance; retry keeps captured price', async () => {
  bumpRequests(sbx, org);
  const before = await balance();
  const [b] = requestJournal().pending();
  const rawBefore = Number((await pg`SELECT count(*) AS n FROM billing_events WHERE org_id = ${org}`)[0].n);
  const accrued = Number((await pg`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}`)[0].accrued_micros);
  await pg.unsafe(`CREATE FUNCTION request_test_fail() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.org_id = '${org}' THEN RAISE EXCEPTION 'injected ledger write failure'; END IF; RETURN NEW; END $$`);
  await pg.unsafe('CREATE TRIGGER request_test_fail BEFORE INSERT ON credit_ledger FOR EACH ROW EXECUTE FUNCTION request_test_fail()');
  try {
    await expect(flushRequestUsage()).rejects.toThrow('injected ledger write failure');
    expect(pendingRequests().get(sbx)).toBe(1);
    expect(await balance()).toBe(before);
    expect((await pg`SELECT * FROM billing_request_watermarks WHERE id = ${b.id}`).length).toBe(0);
    expect(Number((await pg`SELECT count(*) AS n FROM billing_events WHERE org_id = ${org}`)[0].n)).toBe(rawBefore);
    expect(Number((await pg`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org}`)[0].accrued_micros)).toBe(accrued);
  } finally {
    await pg.unsafe('DROP TRIGGER request_test_fail ON credit_ledger');
    await pg.unsafe('DROP FUNCTION request_test_fail()');
  }
  await setConfig(K.REQUESTS_PRICE, 99, 'request-settlement-test');
  expect(await flushRequestUsage()).toEqual([{ sandboxId: sbx, quantity: 1 }]);
  expect(await balance()).toBe(before - 7);
  expect(await flushRequestUsage()).toEqual([]);
});

dbTest('accumulator-only requests agree across org, sandbox, user, series and wallet totals', async () => {
  const b = bucket({ rows_enabled: 0, user_id: 'historical-user', quantity: 4 });
  const before = await balance();
  await settleRequestBucket(b);
  expect(await balance()).toBe(before - 28);
  const orgUsage = await getOrgUsage(org, Date.now() - 86_400_000);
  const sandboxUsage = await getSandboxUsage(org, sbx);
  const bySandbox = await getOrgUsageBySandbox(org, Date.now() - 86_400_000);
  const series = await getOrgUsageSeries(org, Date.now() - 86_400_000, 'hour');
  expect(sandboxUsage.requests).toBe(10);
  expect(sandboxUsage.cost_usd).toBeCloseTo(70 / 1e6, 9);
  expect(orgUsage.total_micros).toBe(70);
  expect(bySandbox.by_sandbox).toEqual([expect.objectContaining({ sandbox_id: sbx, requests: 10, cost_usd: 0.00007 })]);
  expect(series.points.reduce((sum: number, p: any) => sum + p.requests, 0)).toBe(10);
  expect(await getUserSpendMicros(org, 'historical-user', Date.now() - 86_400_000)).toBe(28);
  const [acc] = await pg`SELECT accrued_micros, debited_micros FROM billing_usage_period_org WHERE org_id = ${org}`;
  expect(Number(acc.accrued_micros)).toBe(70);
  expect(Number(acc.debited_micros)).toBe(70);
});

dbTest('disabled mode freezes pending work; replay retains its original month and sinks', async () => {
  const j = new RequestJournal(join(dir, 'old.sqlite'));
  j.capture(sbx, org, null, 11, false, true, new Date('2026-08-31T23:59:59Z'));
  const [old] = j.pending();
  await settleRequestBucket(old);
  const [august] = await pg`SELECT accrued_micros FROM billing_usage_period_org WHERE org_id = ${org} AND period_start = '2026-08-01T00:00:00Z'::timestamptz`;
  expect(Number(august.accrued_micros)).toBe(11);
  j.close();
  bumpRequests(sbx, org);
  const pending = pendingRequests().get(sbx);
  await setConfig(K.BILLING_WRITE_MODE, 'disabled', 'request-settlement-test');
  bumpRequests(sbx, org);
  expect(await flushRequestUsage()).toEqual([]);
  expect(pendingRequests().get(sbx)).toBe(pending);
  await setConfig(K.BILLING_WRITE_MODE, 'events', 'request-settlement-test');
  await flushRequestUsage();
  expect(pendingRequests().get(sbx)).toBeUndefined();
});

dbTest('a failed local acknowledgement after Postgres COMMIT cannot double debit on retry', async () => {
  bumpRequests(sbx, org);
  const j = requestJournal();
  const originalAck = j.acknowledge.bind(j);
  const before = await balance();
  j.acknowledge = () => { throw new Error('injected local acknowledgement failure'); };
  try {
    await expect(flushRequestUsage()).rejects.toThrow('injected local acknowledgement failure');
    expect(await balance()).toBe(before - 99);
    expect(pendingRequests().get(sbx)).toBe(1);
  } finally { j.acknowledge = originalAck; }
  expect(await flushRequestUsage()).toEqual([]);
  expect(await balance()).toBe(before - 99);
  expect(pendingRequests().get(sbx)).toBeUndefined();
});

dbTest('a missing organization retains its bucket without blocking another organization', async () => {
  const j = requestJournal();
  j.capture('sbx_missing_org', 'org_missing', null, 7, true, true, new Date());
  bumpRequests(sbx, org);
  const before = await balance();
  await expect(flushRequestUsage()).rejects.toThrow('request settlement organization missing');
  expect(await balance()).toBe(before - 99);
  expect(pendingRequests().get('sbx_missing_org')).toBe(1);
  expect(pendingRequests().get(sbx)).toBeUndefined();
  j.db.query('DELETE FROM requests WHERE org_id = ?').run('org_missing');
});

dbTest('a bounded flush drains a backlog over successive pages without losing counts', async () => {
  for (let i = 0; i < 270; i++) bumpRequests(`sbx_backlog_${i}`, org);
  expect(pendingRequests().size).toBe(270);
  const before = await balance();
  expect((await flushRequestUsage()).length).toBe(256);
  expect(pendingRequests().size).toBe(14);
  expect((await flushRequestUsage()).length).toBe(14);
  expect(pendingRequests().size).toBe(0);
  expect(await balance()).toBe(before - 270 * 99);
});
