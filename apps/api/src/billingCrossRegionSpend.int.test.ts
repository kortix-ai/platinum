// Spend another region settled, plus spend this region has not shipped yet,
// is all the same money: caps and the usage view must count both, once.
// And a debit whose enforcement scope could not be read is retried, never
// finalized without its charge.
//
// Run: `bun test src/billingCrossRegionSpend.int.test.ts`
import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, makeCreditAccount, cleanupOrg } from './test/factories';
import { db } from './db/client';
import { recordSettlementRows } from './billingSettlementShip';
import { orgPeriodSpendMicros, otherRegionsUsageMicros, monthStartMs } from './spendLimits';
import { userPeriodSpendMicros, getUserLimitsBulk } from './userSpendLimits';
import { finalizeInterval } from './billingFinalize';

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const SBX: string[] = [];
const TPLS: string[] = [];
const USER = `usr_xregion_${process.pid}`;
const period = () => new Date(monthStartMs()).toISOString();

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  for (const id of SBX) {
    await pg`DELETE FROM billing_events WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
    await pg`DELETE FROM sandboxes WHERE id = ${id}`;
  }
  for (const t of TPLS) await pg`DELETE FROM templates WHERE id = ${t}`;
  for (const o of ORGS) await cleanupOrg(pg, o);
  await pg.end();
});

async function org(): Promise<string> {
  const o = await makeOrg(pg!);
  ORGS.push(o);
  await makeCreditAccount(pg!, o, 10_000_000);
  return o;
}

dbTest('a cap counts another region\'s shipped spend PLUS this region\'s unshipped accruals', async () => {
  const o = await org();
  // $4 sandbox + $2 volume shipped from another region.
  await pg!`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, volume_accrued_micros)
            VALUES (${o}, ${period()}::timestamptz, 4000000, 2000000)`;
  await pg!`INSERT INTO billing_usage_period_user (org_id, user_id, period_start, accrued_micros, volume_accrued_micros)
            VALUES (${o}, ${USER}, ${period()}::timestamptz, 4000000, 2000000)`;
  // $4 metered here (an inference charge) and $1 of volume, accrued but still in the outbox.
  await pg!`INSERT INTO billing_events (id, org_id, user_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'bill_xr_' + o}, ${o}, ${USER}, 'inference.tokens', 'input_tokens', 4, 1000000, now())`;
  await db.transaction((tx) => recordSettlementRows(tx, [
    { key: `xr-inf-${o}#org`, kind: 'inference', target: 'org', orgId: o, periodStart: period(), micros: 4_000_000 },
    { key: `xr-inf-${o}#user`, kind: 'inference', target: 'user', orgId: o, userId: USER, periodStart: period(), micros: 4_000_000 },
    { key: `xr-vol-${o}#org`, kind: 'volume', target: 'org', orgId: o, periodStart: period(), micros: 1_000_000 },
    { key: `xr-vol-${o}#user`, kind: 'volume', target: 'user', orgId: o, userId: USER, periodStart: period(), micros: 1_000_000 },
    // Applied globally (claimed, folded into the row) but not yet stamped: counted once, not twice.
    { key: `xr-egr-${o}#org`, kind: 'egress', target: 'org', orgId: o, periodStart: period(), micros: 500_000 },
  ]));
  await pg!`INSERT INTO billing_settlement_claims (key, org_id) VALUES (${`xr-egr-${o}#org`}, ${o})`;
  await pg!`UPDATE billing_usage_period_org SET accrued_micros = accrued_micros + 500000 WHERE org_id = ${o}`;

  // sandbox side 4M + 0.5M shipped + 4M pending, volume side 2M + 1M pending
  expect(await orgPeriodSpendMicros(o, monthStartMs())).toBe(11_500_000);
  expect(await userPeriodSpendMicros(o, USER, monthStartMs())).toBe(11_000_000);
  expect((await getUserLimitsBulk(o)).byUser.get(USER)?.periodSpendMicros).toBe(11_000_000);

  // Shipping moves money from pending to global; the total does not change.
  await pg!`UPDATE billing_settlement_outbox SET shipped_at = now() WHERE key = ${`xr-inf-${o}#org`}`;
  await pg!`UPDATE billing_usage_period_org SET accrued_micros = accrued_micros + 4000000 WHERE org_id = ${o}`;
  expect(await orgPeriodSpendMicros(o, monthStartMs())).toBe(11_500_000);
});

dbTest('the usage view adds what other regions settled as its own line', async () => {
  const o = await org();
  await pg!`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros)
            VALUES (${o}, ${period()}::timestamptz, 4000000)`;
  expect(await otherRegionsUsageMicros(o, monthStartMs())).toBe(4_000_000);
  // This region's own spend is not "other regions".
  await pg!`INSERT INTO billing_events (id, org_id, event_type, size_class, quantity, unit_price_micros, ts)
            VALUES (${'bill_xr2_' + o}, ${o}, 'inference.tokens', 'input_tokens', 1, 1000000, now())`;
  await db.transaction((tx) => recordSettlementRows(tx, [
    { key: `xr2-${o}#org`, kind: 'inference', target: 'org', orgId: o, periodStart: period(), micros: 1_000_000 },
  ]));
  expect(await otherRegionsUsageMicros(o, monthStartMs())).toBe(4_000_000);
  // A window that starts after the period does not claim its month total.
  expect(await otherRegionsUsageMicros(o, monthStartMs() + 1)).toBe(0);
});

dbTest('a failed enforcement-scope lookup leaves the flush unsettled instead of forgiving its debit', async () => {
  const o = await org();
  const tpl = await makeTemplate(pg!);
  const id = await makeSandbox(pg!, { orgId: o, templateId: tpl }, { state: 'running' });
  TPLS.push(tpl); SBX.push(id);
  await pg!`UPDATE sandboxes SET started_at = now() - interval '1 day' WHERE id = ${id}`;
  const at = new Date(Date.now() - 60_000);
  await pg!`UPDATE sandbox_billing_watermark SET billed_through = ${at}, storage_billed_through = ${at} WHERE sandbox_id = ${id}`;
  const args = () => ({
    spec: { sandboxId: id, orgId: o, userId: null, cpu: 1, ramMb: 1024, diskGb: 1 },
    endAt: new Date(), computeUntil: true, terminal: true,
    flags: { enforced: true, allowlist: [o] },
  });

  const execute = db.execute.bind(db);
  let injected = 0;
  (db as any).execute = async (q: any) => {
    const text = JSON.stringify(q?.queryChunks ?? '');
    if (text.includes("metadata->>'internal'") && text.includes('bauth_organization')) {
      injected++;
      throw new Error('temporary org scope read timeout');
    }
    return execute(q);
  };
  try {
    await expect(finalizeInterval(args())).rejects.toThrow(/debit scope unknown/);
  } finally {
    (db as any).execute = execute;
  }
  expect(injected).toBeGreaterThan(0);
  const [w] = await pg!`SELECT finalized_at, billed_through FROM sandbox_billing_watermark WHERE sandbox_id = ${id}`;
  expect(w.finalized_at).toBeNull();
  expect(new Date(w.billed_through).getTime()).toBe(at.getTime());
  const [ev] = await pg!`SELECT count(*)::int AS n FROM billing_events WHERE sandbox_id = ${id}`;
  expect(ev.n).toBe(0);

  // The retry (here: the reconciler's close-out) bills AND debits it.
  const flush = await finalizeInterval(args());
  expect(flush.billed).toBe(true);
  expect(flush.debitedMicros).toBeGreaterThan(0);
  const [b] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${o}`;
  expect(Number(b.balance_micros)).toBe(10_000_000 - flush.debitedMicros);
});
