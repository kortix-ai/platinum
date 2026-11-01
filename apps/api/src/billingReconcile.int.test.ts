// The two database-side invariants, against real rows written by the real
// primitives — not by hand-built fixtures, where a check can agree with itself.
import { expect, afterAll } from 'bun:test';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeCreditAccount, cleanupOrg } from './test/factories';
import { reconcileWallets, reconcileAccruals, reconcileSummary, cashLedgerRows,
         reconcilePayments, COMPARED_KINDS, type ProviderCoverage } from './billingReconcile';

// Both samples read to the end — the only state in which an absence on one side
// is evidence about the other. Stated per call rather than assumed.
const COMPLETE: ProviderCoverage = { kinds: COMPARED_KINDS, providerComplete: true, ledgerComplete: true };

const pg = intPg(2);
afterAll(async () => { await pg.end(); });

const findFor = <T extends { orgId: string }>(fs: T[], orgId: string) => fs.filter((f) => f.orgId === orgId);

// The fixtures below write period_start as a UTC month start because that is
// what production writes: periodStartMs() is Date.UTC(y, m, 1). A bare
// `date_trunc('month', now())` truncates in the SESSION time zone, so on a
// non-UTC connection it produces 2026-08-31T18:30:00Z — a value no producer
// ever emits, and one that only reconciled at all while the reconciler matched
// the ledger by a created_at range instead of by period.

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
             VALUES (${orgId}, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 500000, 0, 10)`;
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
             VALUES (${orgId}, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 500000, 123456, 5)`;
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
             VALUES (${orgId}, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 100000, 900000, 3)`;
    const [f] = findFor((await reconcileAccruals(db)).findings, orgId);
    expect(f).toBeDefined();
    expect(f.debitedMicros).toBeGreaterThan(f.accruedMicros);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// A usage debit with no period row behind it was invisible: the ledger was read
// only through the period rows, so a charge nothing accrued for joined to
// nothing and reconciled clean.
dbTest('a usage debit with no accrual row behind it is reported', async () => {
  const { applyCreditAdjustment, useCredits } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  const metered = await makeOrg(pg);
  const now = new Date();
  const period = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  try {
    // Another org accrued sandbox usage this period: accumulators were being
    // written, so every sandbox debit in it should have a row.
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${metered}, ${period}::timestamptz, 500000, 0, 10)`;
    await applyCreditAdjustment({ orgId, amountMicros: 10_000_000, type: 'grant', idempotencyKey: `rec:${orgId}:grant` });
    await useCredits({ orgId, amountMicros: 5_000_000, idempotencyKey: `rec:${orgId}:orphan`, metadata: { period } });

    const [f] = findFor((await reconcileAccruals(db)).findings, orgId);
    expect(f).toMatchObject({ meter: 'sandbox', kind: 'ledger_mismatch', periodStart: period,
                              accruedMicros: 0, debitedMicros: 0, ledgerUsageMicros: 5_000_000 });
    expect(findFor((await reconcileAccruals(db)).findings, metered)).toEqual([]);

    // The accrual it was owed makes it clean.
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, ${period}::timestamptz, 5000000, 5000000, 1)`;
    expect(findFor((await reconcileAccruals(db)).findings, orgId)).toEqual([]);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id IN (${orgId}, ${metered})`;
    await cleanupOrg(pg, orgId);
    await cleanupOrg(pg, metered);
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
             VALUES (${orgId}, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', 1000, 1004, 5)`;
    expect(findFor((await reconcileAccruals(db)).findings, orgId)).toEqual([]);
  } finally {
    await pg`DELETE FROM billing_usage_period_org WHERE org_id = ${orgId}`;
    await cleanupOrg(pg, orgId);
  }
});

// The false positive this fix exists for. The accrual is keyed by the hour the
// usage happened; the ledger row is written when the settlement RAN. Those are
// different months for anything captured in the last hour of a month and
// settled after midnight, so matching the ledger by created_at reported correct
// billing as `ledger_mismatch` — every month, on real traffic.
dbTest('a settlement that lands in the month after its usage reconciles to the period it accrued to', async () => {
  const { settleRequestBucket } = await import('./requestMeter');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 1_000_000);
    // The last hour of the previous UTC month. settleRequestBucket rejects a ts
    // that is not hour-aligned, so this is the real boundary bucket, not a
    // hand-made timestamp.
    const now = new Date();
    const ts = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 3_600_000).toISOString();
    const batch = { id: `req_rec_period_${orgId}`, sandbox_id: `sbx_rec_${orgId}`, org_id: orgId,
      user_id: null, ts, from: 0, quantity: 3, unit: 7,
      rows_enabled: false, accumulators: true, enforced: true };
    expect(await settleRequestBucket(batch)).toBe(3);

    const [led] = await pg`SELECT metadata->>'period' AS period,
                                  to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') AS created_month
                             FROM credit_ledger WHERE org_id = ${orgId} AND type = 'usage'` as any[];
    // Stamped with the period it accrued to …
    expect(led.period).toBe(ts.slice(0, 7) + '-01T00:00:00.000Z');
    // … while the row itself was written in the month after it.
    expect(led.created_month).toBe(now.toISOString().slice(0, 7));
    expect(led.created_month).not.toBe(ts.slice(0, 7));

    expect(findFor((await reconcileAccruals(db, { sincePeriods: 3 })).findings, orgId)).toEqual([]);
  } finally { await cleanupOrg(pg, orgId); }
});

// credit_ledger.metadata is caller-supplied JSON, and the reconciler now reads a
// period out of it. A cast is the whole reconcile — and the admin endpoint that
// serves it — so one bad value in one row must not take it down. The month and
// the year matter, not just the shape: '2026-13-01T…' and '0000-01-01T…' are
// well-formed to a lax pattern and both raise 22008 on cast.
dbTest('a malformed period stamp falls back instead of erroring the whole reconcile', async () => {
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    await makeCreditAccount(pg, orgId, 0);
    const junk = ['not-a-timestamp', '2026-13-01T00:00:00.000Z', '0000-01-01T00:00:00.000Z',
                  '2026-00-01T00:00:00.000Z', '2026-08-15T00:00:00.000Z', '', 42, null, { a: 1 }];
    for (const [i, period] of junk.entries()) {
      await pg`INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                                          idempotency_key, metadata, created_at)
               VALUES (${`cl_junk_${orgId}_${i}`}, ${orgId}, -500, 0, 'usage',
                       ${`junk:${orgId}:${i}`}, ${pg.json({ period })}, now())`;
    }
    // Every one of those falls back to created_at, so they land on this month.
    await pg`INSERT INTO billing_usage_period_org (org_id, period_start, accrued_micros, debited_micros, settle_count)
             VALUES (${orgId}, date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
                     ${junk.length * 500}, ${junk.length * 500}, ${junk.length})`;
    // Returning at all is half the assertion: an unguarded cast raises 22008
    // here and the caller gets a 500 instead of a reconciliation.
    expect(findFor((await reconcileAccruals(db, { sincePeriods: 3 })).findings, orgId)).toEqual([]);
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
    const rows = (await cashLedgerRows(db, Date.now() - 3_600_000, 500)).rows
      .filter((r) => r.orgId === orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ ref: `pi_cash_${orgId}`, cents: 500, type: 'purchase' });

    // Reconciled against what the provider says, the pair is clean.
    expect(reconcilePayments([{ ref: `pi_cash_${orgId}`, cents: 500, kind: 'charge' }], rows, COMPLETE).findings)
      .toEqual([]);
    // And a provider amount that disagrees is caught end to end.
    expect(reconcilePayments([{ ref: `pi_cash_${orgId}`, cents: 400, kind: 'charge' }], rows, COMPLETE).findings[0].kind)
      .toBe('amount');
  } finally { await cleanupOrg(pg, orgId); }
});

// The reader's own claim about its coverage, against real rows. `complete` is
// what licenses the comparator to call an unmatched provider transaction
// `ungranted`, so a reader that reports a prefix as complete reintroduces the
// alarm this check exists to avoid — and `rows.length === limit` cannot tell the
// two apart on its own.
dbTest('the cash reader reports a truncated window as incomplete', async () => {
  const { applyCreditAdjustment } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  try {
    for (let i = 0; i < 3; i++) {
      await applyCreditAdjustment({ orgId, amountMicros: 1_000_000, type: 'purchase',
        idempotencyKey: `rec:${orgId}:cov:${i}`, externalRef: `pi_cov_${orgId}_${i}`, cashDeltaCents: 100 });
    }
    const short = await cashLedgerRows(db, Date.now() - 3_600_000, 2);
    expect(short.rows).toHaveLength(2);          // limit + 1 is fetched, limit is returned
    expect(short.complete).toBe(false);

    // A limit no smaller than the window is honestly complete.
    const full = await cashLedgerRows(db, Date.now() - 3_600_000, 5000);
    expect(full.complete).toBe(true);
    expect(full.rows.filter((r) => r.orgId === orgId)).toHaveLength(3);
  } finally { await cleanupOrg(pg, orgId); }
});

// A dispute writes two ledger rows under one `dp_` ref, by design — so the pair
// must never reach the comparator. Written by the real primitive, not a fixture,
// because the shape is the whole finding.
dbTest('a real dispute pair is not covered by the payment comparison', async () => {
  const { applyCreditAdjustment } = await import('./credits');
  const { db } = await import('./db/client');
  const orgId = await makeOrg(pg);
  const disputeId = `dp_int_${orgId}`;
  try {
    await applyCreditAdjustment({ orgId, amountMicros: -5_000_000, type: 'dispute',
      idempotencyKey: `dispute:${disputeId}:withdrawn`, externalRef: disputeId, cashDeltaCents: -500 });
    await applyCreditAdjustment({ orgId, amountMicros: 5_000_000, type: 'dispute',
      idempotencyKey: `dispute:${disputeId}:reinstated`, externalRef: disputeId, cashDeltaCents: 500 });

    const rows = (await cashLedgerRows(db, Date.now() - 3_600_000, 5000)).rows
      .filter((r) => r.orgId === orgId);
    // Two rows, one reference: exactly what a one-ref-one-transaction comparison
    // cannot read as anything but a duplicate.
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.ref))).toEqual(new Set([disputeId]));
    expect(rows.reduce((a, r) => a + r.cents, 0)).toBe(0);

    const cmp = reconcilePayments([], rows, COMPLETE);
    expect(cmp.findings).toEqual([]);
    expect(cmp.notCoveredLedgerRows).toBe(2);
  } finally { await cleanupOrg(pg, orgId); }
});

dbTest('the summary is bounded-cardinality totals, never a per-org series', async () => {
  const { db } = await import('./db/client');
  const s = await reconcileSummary(db);
  expect(Object.keys(s).sort()).toEqual([
    'accrualLedgerMismatches', 'accrualOverDebited', 'accrualPeriodsChecked',
    // The compact-usage gate. Counts only: the per-(org, period) drift rows and
    // the invariant breaches behind them are available from reconcileSegments,
    // and putting them here would make the summary grow with the fleet -- the
    // exact thing this test exists to prevent.
    'segmentDrift', 'segmentInvariantBreaches', 'segmentPeriodsChecked',
    'walletDriftAbsMicros', 'walletsChecked', 'walletsMismatched', 'walletsUnbacked',
  ]);
  for (const v of Object.values(s)) expect(Number.isFinite(v)).toBe(true);
});

dbTest('outside dual write mode the summary skips the parity scan and still counts invariants', async () => {
  // Prod 2026-10-31: 'accumulators' since the 09-10 cutover, so the parity's raw
  // side was frozen, yet every 30-minute pass re-read 7.7 GB of segments plus
  // the uptime rows to say so, and died at the 30 s statement_timeout.
  const { db } = await import('./db/client');
  const { PgDialect } = await import('drizzle-orm/pg-core');
  const dialect = new PgDialect();
  const traced = () => {
    const seen: string[] = [];
    return { seen, ex: { execute: (q: any) => { seen.push(dialect.sqlToQuery(q).sql); return db.execute(q); } } };
  };

  const off = traced();
  const s = await reconcileSummary(off.ex, { parity: false, invariantHours: 24 });
  expect(off.seen.some((q) => q.includes('first_seg')), 'no parity scan').toBe(false);
  expect(s.segmentPeriodsChecked, '0 periods checked: not covered, not clean').toBe(0);
  expect(s.segmentDrift).toBe(0);
  expect(off.seen.some((q) => q.includes('misaligned_close') && q.includes('make_interval(hours =>')),
    'the invariant count is the bounded scan').toBe(true);

  // Default (the admin endpoint, and 'dual'): parity runs as before.
  const on = traced();
  await reconcileSummary(on.ex);
  expect(on.seen.some((q) => q.includes('first_seg')), 'parity runs').toBe(true);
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
