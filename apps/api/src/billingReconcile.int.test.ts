// The two database-side invariants, against real rows written by the real
// primitives — not by hand-built fixtures, where a check can agree with itself.
import { expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { reconcileWallets, reconcileAccruals, reconcileSummary, cashLedgerRows,
         reconcilePayments } from './billingReconcile';

const pg = intPg(2);
afterAll(async () => { await pg.end(); });

const findFor = <T extends { orgId: string }>(fs: T[], orgId: string) => fs.filter((f) => f.orgId === orgId);

dbTest('a wallet built by the real primitive reconciles exactly', async () => {
  const { applyCreditAdjustment, useCredits } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await applyCreditAdjustment({ orgId, amountMicros: 10_000_000, type: 'purchase',
      idempotencyKey: `rec:${orgId}:buy`, externalRef: 'pi_rec_1', cashDeltaCents: 1000 });
    await useCredits({ orgId, amountMicros: 2_500_000, idempotencyKey: `rec:${orgId}:use` });
    await applyCreditAdjustment({ orgId, amountMicros: -1_000_000, type: 'refund',
      idempotencyKey: `rec:${orgId}:ref`, externalRef: 're_rec_1', cashDeltaCents: -100 });

    const r = await reconcileWallets(db);
    expect(findFor(r.findings, orgId)).toEqual([]);
    const [acct] = await pg`SELECT balance_micros::bigint AS b FROM credit_accounts WHERE org_id = ${orgId}` as any[];
    expect(Number(acct.b)).toBe(6_500_000);
  } finally { await cleanupOrg(pg, orgId); }
});

// The failure this exists to find: a balance moved without its ledger row, the
// shape a hand repair or a deleted row leaves behind.
dbTest('a balance that no longer sums to its ledger is reported as a mismatch', async () => {
  const { applyCreditAdjustment } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await applyCreditAdjustment({ orgId, amountMicros: 5_000_000, type: 'grant',
      idempotencyKey: `rec:${orgId}:grant` });
    await pg`UPDATE credit_accounts SET balance_micros = balance_micros + 1_234_567 WHERE org_id = ${orgId}`;

    const r = await reconcileWallets(db);
    const [f] = findFor(r.findings, orgId);
    expect(f).toBeDefined();
    expect(f.kind).toBe('mismatch');
    expect(f.driftMicros).toBe(1_234_567);
    expect(f.ledgerRows).toBe(1);
    expect(r.findingCount).toBeGreaterThanOrEqual(1);
  } finally { await cleanupOrg(pg, orgId); }
});

// A pre-ledger account is a different question from a broken sum. Reporting them
// as the same thing buries the second in the first.
dbTest('a balance with no ledger rows is classified separately, not as a mismatch', async () => {
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 7_000_000);
    const [f] = findFor((await reconcileWallets(db)).findings, orgId);
    expect(f.kind).toBe('unbacked');
    expect(f.ledgerRows).toBe(0);
    expect(f.driftMicros).toBe(7_000_000);
  } finally { await cleanupOrg(pg, orgId); }
});

// The normal state for most of the fleet: metered, never charged, because
// enforcement is scoped. Reporting it would bury the real findings.
dbTest('accrued-and-not-debited is not a finding', async () => {
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, date_trunc('month', now()), 500000, 0, 10)`;
    expect(findFor((await reconcileAccruals(db)).findings, orgId)).toEqual([]);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('a period counter that disagrees with the ledger it was written beside is reported', async () => {
  const { useCredits } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await useCredits({ orgId, amountMicros: 400_000, idempotencyKey: `rec:${orgId}:usage` });
    // The counter says a different number from the ledger row beside it.
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, date_trunc('month', now()), 500000, 123456, 5)`;
    const [f] = findFor((await reconcileAccruals(db)).findings, orgId);
    expect(f.kind).toBe('ledger_mismatch');
    expect(f.debitedMicros).toBe(123_456);
    expect(f.ledgerUsageMicros).toBe(400_000);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// The direction that costs a customer money is always a finding, exempt or not.
dbTest('charging more than was metered is reported even for an unenforced org', async () => {
  const { useCredits } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg, { internal: true });
  try {
    await makeCreditAccount(pg, orgId, 0);
    await useCredits({ orgId, amountMicros: 900_000, idempotencyKey: `rec:${orgId}:over` });
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, date_trunc('month', now()), 100000, 900000, 3)`;
    const [f] = findFor((await reconcileAccruals(db)).findings, orgId);
    expect(f).toBeDefined();
    expect(f.debitedMicros).toBeGreaterThan(f.accruedMicros);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// A settlement rounds once per settlement, so the accrual and the debit may
// legitimately differ by up to one µ$ each time. settle_count is the allowance.
dbTest('per-settlement rounding is not reported as over-debiting', async () => {
  const { useCredits } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    await useCredits({ orgId, amountMicros: 1_004, idempotencyKey: `rec:${orgId}:round` });
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, date_trunc('month', now()), 1000, 1004, 5)`;
    expect(findFor((await reconcileAccruals(db)).findings, orgId)).toEqual([]);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

dbTest('the cash reader feeds the comparator the shape it expects', async () => {
  const { applyCreditAdjustment } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await applyCreditAdjustment({ orgId, amountMicros: 6_000_000, type: 'purchase',
      idempotencyKey: `rec:${orgId}:cash`, externalRef: `pi_cash_${orgId}`, cashDeltaCents: 500 });
    const rows = (await cashLedgerRows(db, Date.now() - 3_600_000, 500))
      .filter((r) => r.orgId === orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ref: `pi_cash_${orgId}`, cents: 500, type: 'purchase' });

    // Reconciled against what the provider says, the pair is clean.
    expect(reconcilePayments([{ ref: `pi_cash_${orgId}`, cents: 500, kind: 'charge' }], rows).findings).toEqual([]);
    // And a provider amount that disagrees is caught end to end.
    expect(reconcilePayments([{ ref: `pi_cash_${orgId}`, cents: 400, kind: 'charge' }], rows).findings[0].kind)
      .toBe('amount');
  } finally { await cleanupOrg(pg, orgId); }
});

dbTest('the summary is bounded-cardinality totals, never a per-org series', async () => {
  const { db } = await import('./db/client');
  const s = await reconcileSummary(db);
  expect(Object.keys(s).sort()).toEqual([
    'accrualLedgerMismatches', 'accrualOverDebited', 'accrualPeriodsChecked',
    'walletDriftAbsMicros', 'walletsChecked', 'walletsMismatched', 'walletsUnbacked',
  ]);
  for (const v of Object.values(s)) expect(Number.isFinite(v)).toBe(true);
});

dbTest('reconciliation writes nothing', async () => {
  const { db } = await import('./db/client');
  const before = await pg`SELECT
    (SELECT count(*)::int FROM credit_ledger)   AS l,
    (SELECT count(*)::int FROM credit_accounts) AS a,
    (SELECT COALESCE(sum(balance_micros),0)::bigint FROM credit_accounts) AS bal` as any[];
  await reconcileSummary(db);
  await cashLedgerRows(db, Date.now() - 86_400_000);
  const after = await pg`SELECT
    (SELECT count(*)::int FROM credit_ledger)   AS l,
    (SELECT count(*)::int FROM credit_accounts) AS a,
    (SELECT COALESCE(sum(balance_micros),0)::bigint FROM credit_accounts) AS bal` as any[];
  expect(after[0]).toEqual(before[0]);
});
