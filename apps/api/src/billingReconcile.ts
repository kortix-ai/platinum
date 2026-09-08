// Reconciliation: the checks that answer "does the accounting still add up",
// as opposed to "did each individual write succeed".
//
// Every write in this system is already atomic and replay-safe. That is not the
// same as being consistent: a balance and a ledger can drift through a repair
// someone ran by hand, a column type that truncated, a row deleted to unblock a
// deploy, or a bug we have not found. None of those raise an error at the time,
// and none of them are visible in any existing surface — so they are found by a
// customer, months later, in an amount.
//
// THREE INVARIANTS, each with its own honest set of exceptions:
//
//   1. WALLET  = Σ(signed ledger). The balance is a materialised sum, so it must
//      equal the rows that produced it.
//   2. ACCRUAL vs DEBITS. What was metered and what was charged for it must
//      agree — but only where the org is actually charged. Enforcement is
//      scoped, so "accrued and not debited" is the normal state for most orgs
//      and is not drift.
//   3. PROVIDER vs GRANTS. Real cash that moved at the payment provider must
//      have exactly one ledger row, and the amounts must match.
//
// READ-ONLY BY CONSTRUCTION. This module issues no writes. A repair is an
// auditable adjustment made by a human through the admin credit endpoint, with
// a reason, which lands as an `admin_adjustment` ledger row — never a balance
// overwrite. A reconciler that could fix its own findings would erase the
// evidence of what it was fixing.

import { sql } from 'drizzle-orm';

export type Executor = { execute: (q: any) => Promise<any> };

// ── 1. wallet vs ledger ────────────────────────────────────────────────────

export type WalletFinding = {
  orgId: string;
  balanceMicros: number;
  ledgerSumMicros: number;
  driftMicros: number;
  ledgerRows: number;
  /**
   * 'unbacked'  — a non-zero balance with NO ledger rows at all. Almost always
   *               an account that predates the ledger, or one whose rows were
   *               removed; it is a different question from a sum that is wrong,
   *               and conflating the two buries the second in the first.
   * 'mismatch'  — rows exist and do not sum to the balance. This is the one that
   *               means something is broken.
   */
  kind: 'unbacked' | 'mismatch';
};

/**
 * Compare every wallet against the signed sum of its own ledger.
 *
 * One aggregate over credit_ledger grouped by org, joined to credit_accounts —
 * not a per-org fan-out, which on a fleet with thousands of orgs is thousands of
 * round trips against the hottest table in the system. `limit` bounds what comes
 * back; the count of findings is reported separately so a truncated list is
 * never mistaken for a short one.
 */
export async function reconcileWallets(
  ex: Executor, opts: { limit?: number } = {},
): Promise<{ checked: number; findings: WalletFinding[]; findingCount: number; truncated: boolean }> {
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000);
  const rows = (await ex.execute(sql`
    WITH led AS (
      SELECT org_id,
             COALESCE(SUM(amount_micros), 0)::bigint AS sum_micros,
             COUNT(*)::bigint                        AS n
        FROM credit_ledger
       GROUP BY org_id
    )
    SELECT a.org_id,
           a.balance_micros::bigint                       AS balance,
           COALESCE(led.sum_micros, 0)::bigint            AS ledger_sum,
           COALESCE(led.n, 0)::bigint                     AS ledger_rows,
           (SELECT count(*)::bigint FROM credit_accounts) AS checked,
           (SELECT count(*)::bigint FROM credit_accounts a2
              LEFT JOIN led l2 ON l2.org_id = a2.org_id
             WHERE a2.balance_micros <> COALESCE(l2.sum_micros, 0)) AS drifted
      FROM credit_accounts a
      LEFT JOIN led ON led.org_id = a.org_id
     WHERE a.balance_micros <> COALESCE(led.sum_micros, 0)
     ORDER BY ABS(a.balance_micros - COALESCE(led.sum_micros, 0)) DESC
     LIMIT ${limit}
  `)) as any[];

  const findings: WalletFinding[] = rows.map((r) => {
    const balance = Number(r.balance);
    const ledgerSum = Number(r.ledger_sum);
    const ledgerRows = Number(r.ledger_rows);
    return {
      orgId: r.org_id,
      balanceMicros: balance,
      ledgerSumMicros: ledgerSum,
      driftMicros: balance - ledgerSum,
      ledgerRows,
      kind: ledgerRows === 0 ? 'unbacked' : 'mismatch',
    };
  });
  // The counts come from the same statement as the rows, so they describe the
  // same instant. Two queries would let a settlement land in between and report
  // a total that no list can account for.
  const checked = Number(rows[0]?.checked ?? (await countAccounts(ex)));
  const findingCount = Number(rows[0]?.drifted ?? 0);
  return { checked, findings, findingCount, truncated: findingCount > findings.length };
}

async function countAccounts(ex: Executor): Promise<number> {
  const [r] = (await ex.execute(sql`SELECT count(*)::bigint AS n FROM credit_accounts`)) as any[];
  return Number(r?.n ?? 0);
}

// ── 2. accrual vs debits ───────────────────────────────────────────────────

export type AccrualFinding = {
  orgId: string;
  periodStart: string;
  accruedMicros: number;
  debitedMicros: number;
  ledgerUsageMicros: number;
  /**
   * 'over_debited'   — charged MORE than was metered. The direction that costs a
   *                    customer money, so it is always a finding, exempt or not.
   * 'ledger_mismatch'— the period's debited_micros and the usage rows that
   *                    ACCRUED TO that period disagree. One of the two counters
   *                    is wrong; both are written in the same transaction, so
   *                    they should never differ.
   *
   *                    The match is by accrual period, not by when the ledger
   *                    row was written: a settlement can run in the month after
   *                    the usage it pays for, so created_at names the wrong
   *                    period at every month boundary. Every usage row now
   *                    carries its period in metadata->>'period'. Rows written
   *                    before that stamp existed have no such key and fall back
   *                    to created_at, so they can still false-positive — but
   *                    only for usage settled across a month boundary, and only
   *                    until those periods age out of the window.
   */
  kind: 'over_debited' | 'ledger_mismatch';
};

/**
 * Compare, per (org, period): what was metered, what the period counter says was
 * charged, and what the ledger actually charged.
 *
 * WHAT IS DELIBERATELY NOT A FINDING. accrued > debited is the NORMAL state.
 * Enforcement is scoped — the flag, the allowlist, the internal-org bypass — so
 * most orgs are metered and never charged, and reporting each of them as drift
 * would bury the real ones. Only two things are reported: money taken that was
 * never metered, and the period counter disagreeing with the ledger it was
 * written alongside.
 *
 * ROUNDING. debited_micros accumulates the same integer handed to useCredits,
 * so the comparison against the ledger is an exact equality, not a tolerance.
 * The accrual is un-rounded, so `over_debited` allows one µ$ per settlement —
 * bounded by settle_count, which is why that column is read.
 */
export async function reconcileAccruals(
  ex: Executor, opts: { sincePeriods?: number; limit?: number } = {},
): Promise<{ checked: number; findings: AccrualFinding[]; findingCount: number; truncated: boolean }> {
  const periods = Math.min(Math.max(1, opts.sincePeriods ?? 3), 36);
  const limit = Math.min(Math.max(1, opts.limit ?? 100), 1000);
  const rows = (await ex.execute(sql`
    WITH led AS (
      SELECT org_id,
             COALESCE(
               -- The stamped accrual period. A bare cast would be a denial of
               -- service on the whole reconcile (and the admin endpoint behind
               -- it): metadata is caller-supplied JSON, so one stray value in
               -- one row would error the statement, and CASE short-circuits the
               -- cast only for strings the guard REJECTS. So the guard has to
               -- admit nothing the cast can choke on — month and year are
               -- bounded, not just shaped: '2026-13-01T00:00:00.000Z' and
               -- '0000-01-01T00:00:00.000Z' both match a lax \\d{4}-\\d{2}
               -- pattern and both raise 22008. Anything outside the exact set
               -- the producers emit falls back to created_at.
               CASE WHEN metadata->>'period' ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-01T00:00:00(\\.[0-9]{3})?Z$'
                    THEN (metadata->>'period')::timestamptz END,
               -- Rows written before the stamp existed. AT TIME ZONE 'UTC' on
               -- both sides so this truncates to a UTC month whatever the
               -- session TimeZone is, matching how period_start was computed.
               date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
             ) AS period_start,
             -SUM(amount_micros)::bigint AS usage
        FROM credit_ledger
       WHERE type = 'usage'
         -- Exact lower bound: a usage row is never created BEFORE the period it
         -- pays for. Deliberately no upper bound — a settlement that lands in
         -- the following month is exactly the case this rewrite exists for.
         AND created_at >= date_trunc('month', now()) - (${periods} || ' months')::interval
       GROUP BY 1, 2
    ), p AS (
      SELECT o.org_id, o.period_start, o.accrued_micros, o.debited_micros, o.settle_count,
             COALESCE(led.usage, 0)::bigint AS ledger_usage
        FROM billing_usage_period_org o
        LEFT JOIN led ON led.org_id = o.org_id AND led.period_start = o.period_start
       WHERE o.period_start >= date_trunc('month', now()) - (${periods} || ' months')::interval
    )
    SELECT org_id, period_start, accrued_micros, debited_micros, settle_count, ledger_usage,
           (SELECT count(*)::bigint FROM p) AS checked
      FROM p
     WHERE debited_micros <> ledger_usage
        OR debited_micros > accrued_micros + settle_count
     ORDER BY ABS(debited_micros - ledger_usage) DESC, period_start DESC
     LIMIT ${limit}
  `)) as any[];

  const findings: AccrualFinding[] = rows.map((r) => {
    const debited = Number(r.debited_micros);
    const ledger = Number(r.ledger_usage);
    return {
      orgId: r.org_id,
      periodStart: new Date(r.period_start).toISOString(),
      accruedMicros: Number(r.accrued_micros),
      debitedMicros: debited,
      ledgerUsageMicros: ledger,
      kind: debited !== ledger ? 'ledger_mismatch' : 'over_debited',
    };
  });
  const checked = Number(rows[0]?.checked ?? 0);
  return { checked, findings, findingCount: findings.length, truncated: findings.length >= limit };
}

// ── 3. provider vs grants ──────────────────────────────────────────────────

/** One real cash movement as the payment provider reports it. */
export type ProviderTxn = {
  /** The provider object this is (pi_…, re_…, dp_…). Matches credit_ledger.external_ref. */
  ref: string;
  /** Signed CENTS, positive for money in. Same sign convention as cash_delta_cents. */
  cents: number;
  kind: 'charge' | 'refund' | 'dispute';
};

/** One cash row as our ledger holds it. */
export type LedgerCashRow = { ref: string | null; cents: number; type: string; orgId: string; id: string };

export type PaymentFinding = {
  ref: string;
  providerCents: number | null;
  ledgerCents: number | null;
  /**
   * 'ungranted'  — the provider moved money we have no ledger row for. The
   *                customer paid and received nothing.
   * 'unbacked'   — a ledger cash row with no provider transaction behind it.
   * 'amount'     — both exist and disagree.
   * 'duplicated' — more than one ledger row claims the same provider object.
   */
  kind: 'ungranted' | 'unbacked' | 'amount' | 'duplicated';
  ledgerIds: string[];
};

/**
 * Compare a provider transaction list against our cash ledger rows.
 *
 * PURE, and that is the point: the comparison is the part that has to be right,
 * and it is exhaustively testable without a network. The caller supplies both
 * sides — from a fake adapter in tests, from a read-only provider listing in the
 * admin endpoint — so the same logic covers both.
 *
 * Rows with a NULL external_ref are excluded rather than reported: they are the
 * historical grants a backfill could not attribute, and calling every one of
 * them a finding would make the check useless on day one. They are counted so
 * the blind spot is stated rather than hidden.
 */
export function reconcilePayments(
  provider: readonly ProviderTxn[], ledger: readonly LedgerCashRow[],
): { findings: PaymentFinding[]; matched: number; unattributableLedgerRows: number } {
  const byRef = new Map<string, LedgerCashRow[]>();
  let unattributable = 0;
  for (const row of ledger) {
    if (!row.ref) { unattributable++; continue; }
    const list = byRef.get(row.ref) ?? [];
    list.push(row);
    byRef.set(row.ref, list);
  }
  const findings: PaymentFinding[] = [];
  let matched = 0;
  const seen = new Set<string>();

  for (const txn of provider) {
    seen.add(txn.ref);
    const rows = byRef.get(txn.ref) ?? [];
    if (rows.length === 0) {
      findings.push({ ref: txn.ref, providerCents: txn.cents, ledgerCents: null, kind: 'ungranted', ledgerIds: [] });
      continue;
    }
    if (rows.length > 1) {
      findings.push({ ref: txn.ref, providerCents: txn.cents,
        ledgerCents: rows.reduce((a, r) => a + r.cents, 0), kind: 'duplicated',
        ledgerIds: rows.map((r) => r.id) });
      continue;
    }
    if (rows[0].cents !== txn.cents) {
      findings.push({ ref: txn.ref, providerCents: txn.cents, ledgerCents: rows[0].cents,
        kind: 'amount', ledgerIds: [rows[0].id] });
      continue;
    }
    matched++;
  }
  for (const [ref, rows] of byRef) {
    if (seen.has(ref)) continue;
    findings.push({ ref, providerCents: null, ledgerCents: rows.reduce((a, r) => a + r.cents, 0),
      kind: 'unbacked', ledgerIds: rows.map((r) => r.id) });
  }
  return { findings, matched, unattributableLedgerRows: unattributable };
}

/** Our side of check 3: cash rows in a window, newest first. Read-only. */
export async function cashLedgerRows(
  ex: Executor, sinceMs: number, limit = 500,
): Promise<LedgerCashRow[]> {
  const rows = (await ex.execute(sql`
    SELECT id, org_id, external_ref, type, COALESCE(cash_delta_cents, 0)::int AS cents
      FROM credit_ledger
     WHERE type IN ('purchase', 'topup', 'refund', 'dispute')
       AND created_at >= ${new Date(sinceMs).toISOString()}::timestamptz
     ORDER BY created_at DESC
     LIMIT ${Math.min(Math.max(1, limit), 5000)}
  `)) as any[];
  return rows.map((r) => ({ id: r.id, orgId: r.org_id, ref: r.external_ref ?? null,
                            type: r.type, cents: Number(r.cents) }));
}

/** Bounded-cardinality totals for /metrics. Never per-org series. */
export type ReconcileSummary = {
  walletsChecked: number;
  walletsUnbacked: number;
  walletsMismatched: number;
  walletDriftAbsMicros: number;
  accrualPeriodsChecked: number;
  accrualLedgerMismatches: number;
  accrualOverDebited: number;
};

export async function reconcileSummary(ex: Executor): Promise<ReconcileSummary> {
  const wallets = await reconcileWallets(ex, { limit: 1000 });
  const accruals = await reconcileAccruals(ex, { limit: 1000 });
  return {
    walletsChecked: wallets.checked,
    walletsUnbacked: wallets.findings.filter((f) => f.kind === 'unbacked').length,
    walletsMismatched: wallets.findings.filter((f) => f.kind === 'mismatch').length,
    walletDriftAbsMicros: wallets.findings.reduce((a, f) => a + Math.abs(f.driftMicros), 0),
    accrualPeriodsChecked: accruals.checked,
    accrualLedgerMismatches: accruals.findings.filter((f) => f.kind === 'ledger_mismatch').length,
    accrualOverDebited: accruals.findings.filter((f) => f.kind === 'over_debited').length,
  };
}

// ── provider side, read-only ───────────────────────────────────────────────

/** The subset of the Stripe client this needs. Injected so the comparison above
 *  can be driven by a deterministic fake, and so no module-level singleton is
 *  reached for from a request handler. */
export type StripeCashLister = {
  charges: { list(p: any): Promise<{ data: any[]; has_more?: boolean }> };
  refunds: { list(p: any): Promise<{ data: any[]; has_more?: boolean }> };
};

/**
 * List real cash movements from the payment provider, as ProviderTxn.
 *
 * A charge is keyed by its PAYMENT INTENT, not its charge id, because that is
 * what the ledger stores in external_ref: every later event about the same money
 * (refund, dispute, balance transaction) knows only the PaymentIntent. A charge
 * with no PaymentIntent is skipped rather than keyed by something the ledger
 * cannot match — a finding we invented is worse than one we missed, and the
 * count is returned so the gap is stated.
 *
 * Bounded by construction: one page each, capped, no auto-pagination. This runs
 * behind an admin request, and an unbounded provider walk on a request path is
 * how a reconciliation becomes an outage.
 */
export async function fetchProviderCashTxns(
  stripe: StripeCashLister, sinceMs: number, limit = 100,
): Promise<{ txns: ProviderTxn[]; skippedUnkeyed: number; truncated: boolean }> {
  const created = { gte: Math.floor(sinceMs / 1000) };
  const lim = Math.min(Math.max(1, limit), 100);
  const [charges, refunds] = await Promise.all([
    stripe.charges.list({ created, limit: lim }),
    stripe.refunds.list({ created, limit: lim }),
  ]);
  const txns: ProviderTxn[] = [];
  let skippedUnkeyed = 0;
  for (const ch of charges.data ?? []) {
    // Uncaptured or failed charges moved no money.
    if (ch.paid !== true || ch.status !== 'succeeded') continue;
    const ref = typeof ch.payment_intent === 'string' ? ch.payment_intent : ch.payment_intent?.id;
    if (!ref) { skippedUnkeyed++; continue; }
    // amount_captured, not amount: a partially captured charge moved the smaller
    // number, and that is the number the ledger row was written for.
    txns.push({ ref, cents: Number(ch.amount_captured ?? ch.amount ?? 0), kind: 'charge' });
  }
  for (const re of refunds.data ?? []) {
    if (re.status !== 'succeeded') continue;
    if (!re.id) { skippedUnkeyed++; continue; }
    txns.push({ ref: re.id, cents: -Number(re.amount ?? 0), kind: 'refund' });
  }
  return { txns, skippedUnkeyed, truncated: !!(charges.has_more || refunds.has_more) };
}
