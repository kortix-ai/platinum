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
//      have exactly one ledger row, and the amounts must match — but ONLY over
//      the ground both sides actually cover. Both sides of this one are samples
//      (a paginated provider listing, a LIMITed ledger read) over a set of
//      object kinds, so "no match on the other side" means either a real
//      discrepancy or an unread page. Coverage is therefore an input to the
//      comparison, not a footnote on it: what is not covered is never a
//      finding, and what is covered but incomplete is `unknown`, not missing
//      money. See ProviderCoverage.
//
// READ-ONLY BY CONSTRUCTION. This module issues no writes. A repair is an
// auditable adjustment made by a human through the admin credit endpoint, with
// a reason, which lands as an `admin_adjustment` ledger row — never a balance
// overwrite. A reconciler that could fix its own findings would erase the
// evidence of what it was fixing.

import { sql } from 'drizzle-orm';
import { usageMicros } from './usageSource';
import { PT_REGION, PT_HOME_REGION } from './cpRegion';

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
   *                    they should never differ. A usage debit with NO period
   *                    row, in a period the fleet was writing sandbox
   *                    accumulators, is this finding with both counters zero.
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
  /**
   * Which meter's counters disagree. Volumes are metered into daily receipts
   * (volume_billing_usage) and debited on their own, never through the sandbox
   * counters of billing_usage_period_org, so they are reconciled against their
   * own rows.
   */
  meter: 'sandbox' | 'volume';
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
         -- Volume debits never touch the sandbox counters of
         -- billing_usage_period_org; they are reconciled against their
         -- receipts below.
         AND metadata->>'meter' IS DISTINCT FROM 'volume_storage'
         -- Exact lower bound: a usage row is never created BEFORE the period it
         -- pays for. Deliberately no upper bound — a settlement that lands in
         -- the following month is exactly the case this rewrite exists for.
         --
         -- AT TIME ZONE 'UTC' on both sides, the same way verifySegments' win
         -- and segmentInvariants' window_start already do it. date_trunc
         -- truncates in the SESSION TimeZone, so on a server west of UTC this
         -- bound lands AFTER the UTC month start rather than on it, and the
         -- oldest period in the requested window is silently excluded: measured
         -- against the UTC period keys the writer stores, sincePeriods=3 covered
         -- 4 period rows under UTC and +05:30 and only 3 under America/
         -- Los_Angeles. A reconcile that quietly checks one month fewer than it
         -- was asked for reports full coverage over a window it never read.
         AND created_at >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                           - (${periods} || ' months')::interval
       GROUP BY 1, 2
    ), o AS (
      SELECT org_id, period_start, accrued_micros, debited_micros, settle_count
        FROM billing_usage_period_org
       -- period_start is a UTC month start (billingAccumulator.periodStartMs
       -- uses Date.UTC), so the bound has to be one too — see the note on the
       -- created_at bound above.
       WHERE period_start >= (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                             - (${periods} || ' months')::interval
         -- A row holding only volume accrual is not a sandbox period row: the
         -- volume meter writes it in every write mode, so it says nothing about
         -- whether the sandbox meters were writing accumulators.
         AND (settle_count <> 0 OR accrued_micros <> 0 OR debited_micros <> 0)
    ), metered AS (
      -- Periods in which the fleet wrote sandbox accumulators at all. Only in
      -- those is a sandbox debit without a period row evidence of anything: in
      -- 'events' mode no writer creates one, and every enforced org's debits
      -- would otherwise be reported.
      SELECT DISTINCT period_start FROM o WHERE settle_count > 0
    ), p AS (
      -- FULL JOIN: a usage debit that no period row accounts for is money taken
      -- for nothing metered, and reading the ledger only through the period
      -- rows dropped it without a trace.
      SELECT COALESCE(o.org_id, led.org_id)                AS org_id,
             COALESCE(o.period_start, led.period_start)    AS period_start,
             COALESCE(o.accrued_micros, 0)                 AS accrued_micros,
             COALESCE(o.debited_micros, 0)::bigint         AS debited_micros,
             COALESCE(o.settle_count, 0)::bigint           AS settle_count,
             COALESCE(led.usage, 0)::bigint                AS ledger_usage
        FROM o FULL JOIN led ON led.org_id = o.org_id AND led.period_start = o.period_start
       WHERE o.org_id IS NOT NULL
          OR (led.period_start IN (SELECT period_start FROM metered)
              -- The accrual is shipped as its own outbox row; until it lands
              -- the debit can be ahead of it. Pending is not missing.
              AND NOT EXISTS (
                SELECT 1 FROM billing_settlement_outbox ob
                 WHERE ob.org_id = led.org_id AND ob.period_start = led.period_start
                   AND ob.target = 'org' AND ob.kind <> 'volume' AND ob.shipped_at IS NULL))
    )
    SELECT org_id, period_start, accrued_micros, debited_micros, settle_count, ledger_usage,
           (SELECT count(*)::bigint FROM p) AS checked
      FROM p
     WHERE debited_micros <> ledger_usage
        OR debited_micros > accrued_micros + settle_count
     ORDER BY ABS(debited_micros - ledger_usage) DESC, period_start DESC
     LIMIT ${limit}
  `)) as any[];

  // Volumes: the receipts' debited_micros against the ledger rows that paid
  // for them, per accrual period. A settlement records exactly the sum of the
  // receipt deltas it wrote as one outbox debit, in the same transaction, so
  // this is an equality too. FULL JOIN: a debit with no receipts behind it is
  // as wrong as the reverse. Rounding cannot over-debit here (both columns are
  // floors of the same numerator, the chargeable one no larger), so no
  // allowance is made.
  //
  // Receipts are REGIONAL and the ledger is global, so only the ledger rows
  // this region metered are matched (metadata.region; unstamped rows predate
  // the outbox and were debited in place, in the home region), and a debit
  // still waiting in this region's outbox counts as taken — unless the ledger
  // already holds it. A debit row's key IS its ledger idempotency key, and a
  // shipment whose global commit landed but whose outbox stamp was lost is
  // both, until the retry stamps it: counted twice, it read as a $2 debit for
  // $1 of receipts.
  const volRows = (await ex.execute(sql`
    WITH bound AS (
      SELECT (date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
             - (${periods} || ' months')::interval AS at
    ), led AS (
      SELECT org_id, period_start, SUM(usage)::bigint AS usage FROM (
        SELECT org_id,
               COALESCE(
                 CASE WHEN metadata->>'period' ~ '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-01T00:00:00(\\.[0-9]{3})?Z$'
                      THEN (metadata->>'period')::timestamptz END,
                 date_trunc('month', created_at AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
               ) AS period_start,
               -amount_micros AS usage
          FROM credit_ledger
         WHERE type = 'usage' AND metadata->>'meter' = 'volume_storage'
           AND COALESCE(metadata->>'region', ${PT_HOME_REGION}) = ${PT_REGION || PT_HOME_REGION}
           AND created_at >= (SELECT at FROM bound)
        UNION ALL
        SELECT org_id, period_start, micros AS usage
          FROM billing_settlement_outbox
         WHERE kind = 'volume' AND target = 'debit' AND shipped_at IS NULL
           AND period_start >= (SELECT at FROM bound)
           AND NOT EXISTS (SELECT 1 FROM credit_ledger cl WHERE cl.idempotency_key = billing_settlement_outbox.key)
      ) l GROUP BY 1, 2
    ), rec AS (
      SELECT org_id,
             -- A plain timestamp: date_trunc on a date would truncate in the session zone.
             date_trunc('month', usage_day::timestamp) AT TIME ZONE 'UTC' AS period_start,
             SUM(amount_micros)::bigint  AS accrued,
             SUM(debited_micros)::bigint AS debited
        FROM volume_billing_usage
       WHERE usage_day >= to_char((SELECT at FROM bound) AT TIME ZONE 'UTC', 'YYYY-MM-DD')
       GROUP BY 1, 2
    ), p AS (
      SELECT COALESCE(rec.org_id, led.org_id) AS org_id,
             COALESCE(rec.period_start, led.period_start) AS period_start,
             COALESCE(rec.accrued, 0) AS accrued_micros,
             COALESCE(rec.debited, 0) AS debited_micros,
             COALESCE(led.usage, 0)   AS ledger_usage
        FROM rec FULL JOIN led ON led.org_id = rec.org_id AND led.period_start = rec.period_start
       WHERE COALESCE(rec.period_start, led.period_start) >= (SELECT at FROM bound)
    )
    SELECT org_id, period_start, accrued_micros, debited_micros, ledger_usage,
           (SELECT count(*)::bigint FROM p) AS checked
      FROM p
     WHERE debited_micros <> ledger_usage OR debited_micros > accrued_micros
     ORDER BY ABS(debited_micros - ledger_usage) DESC, period_start DESC
     LIMIT ${limit}
  `)) as any[];

  const finding = (meter: AccrualFinding['meter']) => (r: any): AccrualFinding => {
    const debited = Number(r.debited_micros);
    const ledger = Number(r.ledger_usage);
    return {
      orgId: r.org_id,
      periodStart: new Date(r.period_start).toISOString(),
      accruedMicros: Number(r.accrued_micros),
      debitedMicros: debited,
      ledgerUsageMicros: ledger,
      kind: debited !== ledger ? 'ledger_mismatch' : 'over_debited',
      meter,
    };
  };
  const findings = [...rows.map(finding('sandbox')), ...volRows.map(finding('volume'))]
    .sort((a, b) => Math.abs(b.debitedMicros - b.ledgerUsageMicros) - Math.abs(a.debitedMicros - a.ledgerUsageMicros)
      || b.periodStart.localeCompare(a.periodStart))
    .slice(0, limit);
  const checked = Number(rows[0]?.checked ?? 0) + Number(volRows[0]?.checked ?? 0);
  return { checked, findings, findingCount: findings.length,
           truncated: rows.length >= limit || volRows.length >= limit };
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

/** The provider object kinds this comparison is able to judge. */
export type ComparedKind = 'charge' | 'refund';

/**
 * What the two samples handed to reconcilePayments actually cover.
 *
 * Neither side is the whole truth. The provider listing is paginated and capped;
 * the ledger read is LIMITed. So "this row has no counterpart" is ambiguous by
 * construction — it means either a real discrepancy or a page nobody fetched —
 * and no amount of looking at the rows can separate the two. The caller is the
 * only one that knows, so it says, and the comparator refuses to render the
 * verdicts its inputs cannot support.
 */
export type ProviderCoverage = {
  /**
   * The provider object kinds actually listed. A ledger row of any other kind is
   * out of scope and is never compared.
   *
   * DISPUTES ARE NOT IN HERE, and not by omission. Two reasons, either one
   * sufficient. First, nothing lists them: fetchProviderCashTxns reads charges
   * and refunds, so comparing dispute rows against it makes every dispute an
   * `unbacked` alarm about money that was never missing. Second, a dispute does
   * not fit one-ref-one-transaction at all: the withdrawal and the reinstatement
   * are two ledger rows under the SAME `dp_` external_ref (refunds.ts, the
   * `dispute:<id>:withdrawn` / `:reinstated` pair), so even a complete dispute
   * listing would make a healthy pair look `duplicated`. That the pair nets to
   * zero cash is asserted where it is written, in refunds.test.ts.
   */
  kinds: ReadonlySet<ComparedKind>;
  /** Every provider transaction in the window was read — no page cap was hit. */
  providerComplete: boolean;
  /** Every ledger cash row in the window was read — no LIMIT was hit. */
  ledgerComplete: boolean;
};

/** The kinds the provider reader below can actually produce, hence the kinds the
 *  comparison covers. Exported so the route and the tests name one set. */
export const COMPARED_KINDS: ReadonlySet<ComparedKind> = new Set<ComparedKind>(['charge', 'refund']);

/**
 * Which provider object a cash ledger row claims to be backed by.
 *
 * `topup` and `purchase` are both a charge — different products, one PaymentIntent
 * each. An unrecognised type returns null and is treated as out of scope: a row
 * type this module has never heard of cannot be judged against anything, and
 * guessing is how a new ledger type ships as a fleet-wide accounting alarm.
 */
function ledgerKind(type: string): ComparedKind | 'dispute' | null {
  switch (type) {
    case 'purchase': case 'topup': return 'charge';
    case 'refund': return 'refund';
    case 'dispute': return 'dispute';
    default: return null;
  }
}

const WHY_PROVIDER_INCOMPLETE =
  'the provider listing did not reach the end of the window, so the matching transaction may be on a page that was never read';
const WHY_LEDGER_INCOMPLETE =
  'the ledger read hit its row limit, so the matching ledger row may be outside the sample';

export type PaymentFinding = {
  ref: string;
  providerCents: number | null;
  ledgerCents: number | null;
  /**
   * 'ungranted'  — the provider moved money we have no ledger row for. The
   *                customer paid and received nothing. Only ever emitted when
   *                the LEDGER side is complete; otherwise the row we would be
   *                accusing may simply be past the limit.
   * 'unbacked'   — a ledger cash row with no provider transaction behind it.
   *                Only ever emitted when the PROVIDER side is complete.
   * 'amount'     — both exist and disagree.
   * 'duplicated' — more than one ledger row claims the same provider object.
   * 'unknown'    — one side matched nothing and the other side was incomplete,
   *                so the absence proves nothing. NOT missing money: it is the
   *                honest answer where the two above would have been a guess.
   *                `why` names the side that was short.
   */
  kind: 'ungranted' | 'unbacked' | 'amount' | 'duplicated' | 'unknown';
  ledgerIds: string[];
  /** Set on 'unknown' only: which incompleteness made the verdict unsafe. */
  why?: string;
};

export type PaymentReconciliation = {
  findings: PaymentFinding[];
  matched: number;
  /** Ledger rows with no external_ref: nothing to match on, so not compared. */
  unattributableLedgerRows: number;
  /** Ledger rows of a kind outside `coverage.kinds` — disputes, mostly. */
  notCoveredLedgerRows: number;
  /** Provider transactions of a kind outside `coverage.kinds`. */
  notCoveredProviderTxns: number;
};

/**
 * Compare a provider transaction list against our cash ledger rows, over the
 * ground the caller says both samples cover.
 *
 * PURE, and that is the point: the comparison is the part that has to be right,
 * and it is exhaustively testable without a network. The caller supplies both
 * sides — from a fake adapter in tests, from a read-only provider listing in the
 * admin endpoint — so the same logic covers both.
 *
 * `coverage` is REQUIRED rather than defaulted to "complete". A caller that
 * forgets it should fail to compile, not quietly get back the accusation that
 * every unfetched page is stolen money.
 *
 * Rows with a NULL external_ref are excluded rather than reported: they are the
 * historical grants a backfill could not attribute, and calling every one of
 * them a finding would make the check useless on day one. They are counted so
 * the blind spot is stated rather than hidden.
 */
export function reconcilePayments(
  provider: readonly ProviderTxn[], ledger: readonly LedgerCashRow[], coverage: ProviderCoverage,
): PaymentReconciliation {
  const byRef = new Map<string, LedgerCashRow[]>();
  let unattributable = 0;
  let notCoveredLedgerRows = 0;
  for (const row of ledger) {
    const kind = ledgerKind(row.type);
    // Scope before key. A dispute row is out of scope whether or not it carries
    // a ref, and counting it as unattributable would blame a missing reference
    // for a row that would not have been compared with one.
    if (kind === null || !coverage.kinds.has(kind as ComparedKind)) { notCoveredLedgerRows++; continue; }
    if (!row.ref) { unattributable++; continue; }
    const list = byRef.get(row.ref) ?? [];
    list.push(row);
    byRef.set(row.ref, list);
  }
  const findings: PaymentFinding[] = [];
  let matched = 0;
  let notCoveredProviderTxns = 0;
  const seen = new Set<string>();

  for (const txn of provider) {
    if (!coverage.kinds.has(txn.kind as ComparedKind)) { notCoveredProviderTxns++; continue; }
    seen.add(txn.ref);
    const rows = byRef.get(txn.ref) ?? [];
    if (rows.length === 0) {
      // The dangerous direction: `ungranted` reads as "they paid and got
      // nothing", which an operator acts on immediately. A truncated ledger read
      // produces it for every perfectly-granted payment past the limit.
      findings.push(coverage.ledgerComplete
        ? { ref: txn.ref, providerCents: txn.cents, ledgerCents: null, kind: 'ungranted', ledgerIds: [] }
        : { ref: txn.ref, providerCents: txn.cents, ledgerCents: null, kind: 'unknown',
            ledgerIds: [], why: WHY_LEDGER_INCOMPLETE });
      continue;
    }
    // Both of the next two are safe under incompleteness: they are decided by
    // rows that are present on both sides, and more rows can only add findings,
    // never retract these.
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
    const ledgerCents = rows.reduce((a, r) => a + r.cents, 0);
    const ledgerIds = rows.map((r) => r.id);
    // Symmetric to the above: a provider listing that stopped at its page cap
    // has not shown that these rows are unbacked, only that it did not reach them.
    findings.push(coverage.providerComplete
      ? { ref, providerCents: null, ledgerCents, kind: 'unbacked', ledgerIds }
      : { ref, providerCents: null, ledgerCents, kind: 'unknown', ledgerIds, why: WHY_PROVIDER_INCOMPLETE });
  }
  return { findings, matched, unattributableLedgerRows: unattributable,
           notCoveredLedgerRows, notCoveredProviderTxns };
}

/**
 * Our side of check 3: cash rows in a window, newest first. Read-only.
 *
 * Reports whether the window was exhausted, because the caller cannot infer it:
 * `rows.length === limit` is equally consistent with "exactly that many exist"
 * and "that many were taken off the front of a longer list". So fetch limit + 1
 * and return the extra row's existence instead of the row. Without this the
 * comparator has no way to know it is looking at a prefix, and every legitimate
 * payment whose grant fell past the limit is reported as money the customer
 * never received.
 */
export async function cashLedgerRows(
  ex: Executor, sinceMs: number, limit = 500,
): Promise<{ rows: LedgerCashRow[]; complete: boolean }> {
  const lim = Math.min(Math.max(1, limit), 5000);
  const rows = (await ex.execute(sql`
    SELECT id, org_id, external_ref, type, COALESCE(cash_delta_cents, 0)::int AS cents
      FROM credit_ledger
     WHERE type IN ('purchase', 'topup', 'refund', 'dispute')
       AND created_at >= ${new Date(sinceMs).toISOString()}::timestamptz
     ORDER BY created_at DESC
     LIMIT ${lim + 1}
  `)) as any[];
  return {
    rows: rows.slice(0, lim).map((r) => ({ id: r.id, orgId: r.org_id, ref: r.external_ref ?? null,
                                           type: r.type, cents: Number(r.cents) })),
    complete: rows.length <= lim,
  };
}

/** Bounded-cardinality totals for /metrics. Never per-org series. */
export type SegmentFinding = {
  orgId: string;
  periodStart: string;
  /**
   * 'quantity_drift' — the segments and the per-minute rows disagree about how
   *                    much was used in a period. This must be EXACTLY zero, not
   *                    within a tolerance: the segment quantities are folded from
   *                    the very rows the same transaction inserts, never
   *                    re-metered from the shape, so parity is a tautology while
   *                    dual-write is on. A difference is a bug in the fold, and
   *                    it is the one finding that blocks the cutover outright.
   * 'money_drift'    — the segments' accrued money and the period accumulator
   *                    disagree. Same argument, same transaction.
   */
  kind: 'quantity_drift' | 'money_drift';
  detail: string;
};

/**
 * How many accrual months the rows-vs-segments parity check examines by default.
 *
 * Two: the current period and the one before it, so a cutover run in the first
 * minutes of a month still compares the month that actually holds the traffic.
 * It is a bound on a scan of `billing_events`, not a policy — see reconcileSegments.
 */
export const SEGMENT_PARITY_PERIODS = 2;

export type SegmentInvariant = {
  kind: 'duplicate_open' | 'misaligned_close' | 'billed_over_span' | 'nonuniform';
  count: number;
  detail: string;
};

/**
 * Does the compact representation say the same thing as the rows it replaces?
 *
 * THIS IS THE CUTOVER GATE. Nothing else can answer it: once the per-minute rows
 * stop, there is no second record to compare against, so the window in which the
 * question is answerable is exactly the window in which both are being written.
 *
 * Scoped to settlements from the first segment onward. Comparing whole periods
 * would charge the segments with history that predates them and report drift for
 * every org on the day dual-write is enabled.
 *
 * BOUNDED IN WHAT IT SCANS, not just in what it returns. `limit` caps the rows
 * that come BACK; on its own that is not a bound at all, because both sides are
 * aggregates and the aggregate is computed before the LIMIT ever applies. The
 * raw side reads `billing_events` — the largest table in the database, and the
 * one that grows for every minute of every sandbox for as long as dual-write is
 * on — so an unwindowed version of this becomes a full scan of it, on a request
 * path (the admin endpoint) and on a 60s tick (the sentinel).
 *
 * So `sincePeriods` bounds it to the last N accrual months, and the SAME bound
 * is applied to BOTH sides. That symmetry is the whole reason it is safe: a
 * segment's period_start IS the UTC month of every raw row folded into it, so
 * filtering raw rows at a UTC month start excludes exactly the (org, period)
 * pairs the segment filter excludes. Cut only one side and the comparison would
 * report drift for every org whose earlier months were half-excluded, which is
 * the failure mode of a naive time window on a parity check.
 *
 * What the window costs is stated rather than hidden: drift in a period older
 * than the window is NOT looked at. In `dual` that is not a gap in practice —
 * dual-write is a rollout state measured in days, not months — and `sincePeriods`
 * is there for the case where it is.
 *
 * AND WHAT IT STILL COSTS, MEASURED, because "bounded" is not "cheap". On a
 * fleet-shaped fixture (700 sandboxes, 60s cadence, 3 rows each, 3.02M uptime
 * rows in the window against 1,400 segments) this plans as an index scan on
 * billing_ts_idx and runs in 1.40 s — roughly 0.46 µs per in-window row, so a
 * full month of that fleet is tens of seconds. That is why this is on the
 * operator's pre-flight, the admin endpoint and a slow background pass, and NOT
 * on the leader's 60s tick: segmentInvariants below is what runs there.
 */
export async function reconcileSegments(
  ex: Executor,
  opts: {
    limit?: number; sincePeriods?: number; orgId?: string;
    /** segmentInvariants' recentHours. Unset reads every segment (pre-flights). */
    invariantRecentHours?: number;
  } = {},
): Promise<{
  checked: number; findings: SegmentFinding[]; invariants: SegmentInvariant[];
  /** Accrual months examined, and the instant they start at — so a caller can
   *  say what a clean answer actually covered rather than implying "everything". */
  periodsScanned: number; windowStart: string | null;
  /** The row cap was reached, so `findings` is a prefix of a longer list. */
  truncated: boolean;
}> {
  const limit = Math.min(Math.max(1, opts.limit ?? 200), 1000);
  const periods = Math.min(Math.max(1, opts.sincePeriods ?? SEGMENT_PARITY_PERIODS), 36);
  // Optional single-org scope. The gate itself is fleet-wide and must stay that
  // way, but "does THIS org's fold disagree" is a question worth being able to
  // ask: an operator investigating one tenant should not have to read a
  // fleet-wide report, and a test cannot otherwise attribute a fleet-wide
  // finding to the fixture that caused it on a database it shares with other
  // suites.
  // ::text is not decoration. These land inside CTEs whose only reference to the
  // parameter is this comparison, so Postgres has nothing to infer a type from
  // and raises 42P18, "could not determine data type of parameter". Same shape
  // as the uncast argument that broke prewarm for twelve days.
  const orgScope = opts.orgId ? sql` AND org_id = ${opts.orgId}::text` : sql``;
  const orgScopeBe = opts.orgId ? sql` AND be.org_id = ${opts.orgId}::text` : sql``;

  const rows = (await ex.execute(sql`
    -- WHERE EACH SANDBOX'S DUAL-WRITE ERA BEGINS, per sandbox — NOT one global
    -- min(created_at) over the segment table, which is what this used to be
    -- and which is wrong in both directions.
    --
    -- created_at is when the segment ROW WAS INSERTED; the raw row it was
    -- written alongside carries the settlement INSTANT, which the writer
    -- captured a few milliseconds earlier. Measured on a rig: raw ts
    -- 01:55:59.115, segment created_at 01:55:59.119. So the very first
    -- settlement's rows sat 4 ms BELOW the bound and were dropped from the raw
    -- side while their seconds stayed on the segment side.
    --
    -- On a fleet with exactly one settlement that produced NO finding and no
    -- alarm — the raw CTE emitted no row for the pair, the inner join dropped
    -- it, and the gate reported checked: 0, which reads exactly like "nothing
    -- is wrong". On a fleet with several it produced the opposite: seg > raw for
    -- the earliest period, i.e. a permanent false segment_drift that no
    -- operator could ever clear. Both were invisible while nothing called this.
    --
    -- A segment's own started_at is the instant its coverage begins, and a
    -- settlement's raw row carries the END of the interval it bills — so
    -- ts > min(started_at) for THAT sandbox admits every dual-era row and
    -- excludes every pre-dual one, exactly. Per sandbox rather than global
    -- because dual-write does not begin at the same instant for every box: with
    -- one global bound, a sandbox whose first segment came later contributed
    -- pre-dual rows to a period whose segments do not cover them.
    --
    -- A sandbox with NO segments at all is excluded here rather than reported.
    -- That is deliberate division of labour, not a blind spot: rows with no
    -- segment are exactly what uncoveredMeteredRows exists to find, and folding
    -- them in here would report one defect as two, under a name (drift) that
    -- points at the fold rather than at the process that wrote them.
    --
    -- READ ONLY FOR THE SANDBOXES AND (org, period) PAIRS THE RAW SIDE HAS.
    -- The output is an inner join of the two sides, so a segment group with no
    -- raw twin and a sandbox with no raw row in the window can never reach it.
    -- Aggregating them anyway was a GROUP BY over every segment ever written
    -- plus a scan of every segment in the window (period_start alone has no
    -- index): 6.4M rows / 6 GB on prod 2026-10-30, past the statement timeout
    -- on every summary. Now each sandbox's first segment is one probe of
    -- (sandbox_id, started_at) and each pair one range of (org_id, period_start).
    WITH win AS (
      SELECT (date_trunc('month', now() AT TIME ZONE 'UTC')
              - ${sql.raw(String(periods - 1))} * interval '1 month') AT TIME ZONE 'UTC' AS t
    ),
    raw_sbx AS (
      SELECT DISTINCT be.sandbox_id
        FROM billing_events be CROSS JOIN win w
       WHERE be.event_type = 'sandbox.uptime' AND be.ts >= w.t${orgScopeBe}
    ),
    first_seg AS (
      SELECT r.sandbox_id, f.t0
        FROM raw_sbx r
        CROSS JOIN LATERAL (SELECT min(g.started_at) AS t0 FROM billing_usage_segments g
                             WHERE g.sandbox_id = r.sandbox_id) f
       WHERE f.t0 IS NOT NULL
    ),
    raw AS (
      -- date_trunc('month', ts) truncates in the SESSION timezone, and the
      -- writer's period_start is a UTC month start (billingAccumulator.periodStartMs
      -- uses Date.UTC). On any server not set to UTC the two differ by the
      -- offset -- measured at +05:30 on a rig, where every single (org, period)
      -- pair failed to join and the reconciler reported "checked: 0", which
      -- reads exactly like "nothing is wrong". Pin the zone explicitly.
      SELECT be.org_id,
             (date_trunc('month', be.ts AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS period_start,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'cpu'), 0)::numeric cpu,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'ram_gib'), 0)::numeric ram,
             COALESCE(sum(be.quantity) FILTER (WHERE be.size_class = 'storage'), 0)::numeric sto,
             COALESCE(sum(${usageMicros('be')}), 0)::numeric micros
        FROM billing_events be
        JOIN first_seg f ON f.sandbox_id = be.sandbox_id
        CROSS JOIN win w
       WHERE be.event_type = 'sandbox.uptime'
         -- this sandbox's dual-write era, and inside the scanned months
         AND be.ts > f.t0
         AND be.ts >= w.t${orgScopeBe}
       GROUP BY 1, 2
    ),
    -- win (above) is the UTC month start N-1 months back, computed the same way
    -- period_start was (billingAccumulator.periodStartMs uses Date.UTC), so the
    -- bound lands ON a period boundary on any server whatever its TimeZone is.
    -- A bound in the middle of a month would split one (org, period) pair
    -- across the filter and manufacture drift out of the window itself.
    seg AS (
      SELECT org_id, period_start,
             sum(cpu_secs)::numeric cpu, sum(ram_gib_secs)::numeric ram,
             sum(storage_gib_secs)::numeric sto, sum(accrued_micros)::numeric micros
        FROM billing_usage_segments, win w
       WHERE period_start >= w.t${orgScope}
         AND (org_id, period_start) IN (SELECT org_id, period_start FROM raw)
       GROUP BY 1, 2
    )
    SELECT seg.org_id, seg.period_start::text AS period_start,
           seg.cpu seg_cpu, raw.cpu raw_cpu, seg.ram seg_ram, raw.ram raw_ram,
           seg.sto seg_sto, raw.sto raw_sto,
           seg.micros seg_micros, raw.micros raw_micros
      FROM seg JOIN raw ON raw.org_id = seg.org_id AND raw.period_start = seg.period_start
     ORDER BY seg.period_start DESC, seg.org_id
     LIMIT ${limit}`)) as any as any[];

  const findings: SegmentFinding[] = [];
  for (const r of rows) {
    const q: string[] = [];
    for (const [name, a, b] of [['cpu_secs', r.seg_cpu, r.raw_cpu],
                                ['ram_gib_secs', r.seg_ram, r.raw_ram],
                                ['storage_gib_secs', r.seg_sto, r.raw_sto]] as const) {
      if (Number(a) !== Number(b)) q.push(`${name} segments=${a} rows=${b}`);
    }
    if (q.length > 0) {
      findings.push({ orgId: r.org_id, periodStart: r.period_start, kind: 'quantity_drift', detail: q.join('; ') });
    }
    // Money is compared at micro-dollar resolution, which is the column's own
    // scale. Both sides sum the same un-rounded per-row micros.
    const segM = Number(r.seg_micros), rawM = Number(r.raw_micros);
    if (Math.abs(segM - rawM) > 1e-6) {
      findings.push({ orgId: r.org_id, periodStart: r.period_start, kind: 'money_drift',
                      detail: `accrued_micros segments=${segM} rows=${rawM}` });
    }
  }

  const inv = await segmentInvariants(ex, periods,
    opts.invariantRecentHours === undefined ? {} : { recentHours: opts.invariantRecentHours });

  return {
    checked: rows.length, findings, invariants: inv.invariants,
    periodsScanned: periods,
    windowStart: inv.windowStart,
    truncated: rows.length >= limit,
  };
}

/**
 * The segment table's own invariants, WITHOUT the parity aggregate.
 *
 * Split out because the two halves of reconcileSegments have wildly different
 * costs and wildly different cadences. Parity reads `billing_events` — the
 * largest table there is — so it belongs on an operator's pre-flight and on a
 * slow background pass. These four read `billing_usage_segments` alone, which is
 * bounded by construction (one row per sandbox, resource and period: the whole
 * point of the compact representation), so they are cheap enough to run on the
 * leader's 60s tick and that is where the post-cutover sentinel runs them.
 *
 * Deliberately NOT windowed. They are properties of the table, one breach
 * anywhere means apportionment is already unsound, and windowing a scan that is
 * already bounded would trade a real bound for a decorative one.
 */
export async function segmentInvariants(
  ex: Executor, periods = SEGMENT_PARITY_PERIODS,
  opts: { recentHours?: number } = {},
): Promise<{ invariants: SegmentInvariant[]; breaches: number; windowStart: string | null }> {
  const p = Math.min(Math.max(1, periods), 36);
  // The table is NOT bounded: closed segments accumulate for ever (prod
  // 2026-10-14: 642k rows, 637 MB, +40-75k a day), so four full scans of it on
  // every 60 s tick became the largest read on the database and pushed the rest
  // of the fleet's queries into the statement timeout.
  //
  // `recentHours` narrows the scan to segments that can still have changed, and
  // that set is exact rather than a sample: every writer (billingSegmentWriter)
  // updates a segment only WHERE ended_at IS NULL, and closing one sets
  // ended_at = settled_through, which leaves all four invariants with the value
  // they had while it was open. So a breach is born in an open segment, and an
  // open segment, or one closed within the window, is where a new one can be.
  // Both arms are served by the ended_at index. The sentinel's summary cadence
  // uses a 24 h window too (SENTINEL_SUMMARY_INVARIANT_HOURS): the unwindowed form
  // reads the whole table and never finished inside prod's statement_timeout. It
  // remains for operator pre-flights, which run it with their own budget.
  const scope = opts.recentHours === undefined
    ? sql``
    : sql` WHERE ended_at IS NULL OR ended_at >= now() - make_interval(hours => ${opts.recentHours})`;
  const [inv] = (await ex.execute(sql`
    SELECT
      -- Carried here rather than off the parity rows: those can legitimately be
      -- empty, and a coverage statement that disappears exactly when the check
      -- finds nothing is the one that gets misread as "everything is fine".
      ((date_trunc('month', now() AT TIME ZONE 'UTC')
        - ${sql.raw(String(p - 1))} * interval '1 month') AT TIME ZONE 'UTC')::text AS window_start,
      (SELECT count(*) FROM (SELECT sandbox_id, bill_state FROM billing_usage_segments
         WHERE ended_at IS NULL GROUP BY 1, 2 HAVING count(*) > 1) d)::int AS duplicate_open,
      -- One pass for the other three, not a scan each.
      count(*) FILTER (WHERE ended_at IS NOT NULL AND ended_at <> settled_through)::int AS misaligned_close,
      count(*) FILTER (WHERE billed_secs > EXTRACT(EPOCH FROM (settled_through - started_at)))::int AS billed_over_span,
      count(*) FILTER (WHERE close_reason IS DISTINCT FROM 'cap'
          AND EXTRACT(EPOCH FROM (COALESCE(ended_at, settled_through) - started_at)) - billed_secs
              > settle_count)::int AS nonuniform
      FROM billing_usage_segments${scope}`)) as any as any[];

  const invariants: SegmentInvariant[] = [];
  const push = (kind: SegmentInvariant['kind'], detail: string) => {
    const n = Number((inv as any)?.[kind] ?? 0);
    if (n > 0) invariants.push({ kind, count: n, detail });
  };
  push('duplicate_open', 'more than one open segment for a (sandbox, resource); every reader counts both');
  push('misaligned_close', 'a segment ends somewhere other than its own settled_through, so its span covers seconds it never billed');
  push('billed_over_span', 'a segment billed more seconds than it spans; apportioning it overstates usage');
  push('nonuniform', 'a non-capped segment lost wall-clock it never billed; it will be attributed wholesale rather than apportioned');

  return {
    invariants,
    breaches: invariants.reduce((a, i) => a + i.count, 0),
    windowStart: (inv as any)?.window_start ? String((inv as any).window_start) : null,
  };
}

export type ReconcileSummary = {
  walletsChecked: number;
  walletsUnbacked: number;
  walletsMismatched: number;
  walletDriftAbsMicros: number;
  accrualPeriodsChecked: number;
  accrualLedgerMismatches: number;
  accrualOverDebited: number;
  segmentPeriodsChecked: number;
  segmentDrift: number;
  segmentInvariantBreaches: number;
};

/**
 * `parity`: run the rows-vs-segments parity (reconcileSegments). The caller
 * passes billing.write_mode === 'dual'. That is the only mode with two records
 * to compare; in any other mode the raw side is frozen at the cutover, and the
 * check re-reads the two largest tables for an answer fixed long ago. Prod
 * 2026-10-31, in 'accumulators' since 09-10: a min(started_at) GROUP BY over
 * 8.0M segments (7.7 GB), the uptime rows, and an unbounded invariant scan of
 * all segments. That hit the 30 s statement_timeout on most 30-minute passes.
 * Skipped, it reports 0 periods checked: "not covered", per the metric's HELP,
 * which is the truth.
 *
 * `invariantHours`: the window for the invariant count. It is the same bounded
 * scan the sentinel's summary pass runs (525 ms on that table). When parity is
 * skipped it defaults to 24; when parity runs it bounds reconcileSegments'
 * invariants too, and unset there reads every segment (the admin endpoint).
 */
export async function reconcileSummary(
  ex: Executor, opts: { parity?: boolean; invariantHours?: number } = {},
): Promise<ReconcileSummary> {
  const wallets = await reconcileWallets(ex, { limit: 1000 });
  const accruals = await reconcileAccruals(ex, { limit: 1000 });
  const segments = opts.parity === false ? null
    : await reconcileSegments(ex, { limit: 1000, invariantRecentHours: opts.invariantHours });
  const invariants = segments?.invariants
    ?? (await segmentInvariants(ex, SEGMENT_PARITY_PERIODS, { recentHours: opts.invariantHours ?? 24 })).invariants;
  return {
    walletsChecked: wallets.checked,
    walletsUnbacked: wallets.findings.filter((f) => f.kind === 'unbacked').length,
    walletsMismatched: wallets.findings.filter((f) => f.kind === 'mismatch').length,
    walletDriftAbsMicros: wallets.findings.reduce((a, f) => a + Math.abs(f.driftMicros), 0),
    accrualPeriodsChecked: accruals.checked,
    accrualLedgerMismatches: accruals.findings.filter((f) => f.kind === 'ledger_mismatch').length,
    accrualOverDebited: accruals.findings.filter((f) => f.kind === 'over_debited').length,
    segmentPeriodsChecked: segments?.checked ?? 0,
    segmentDrift: segments?.findings.length ?? 0,
    segmentInvariantBreaches: invariants.reduce((a, i) => a + i.count, 0),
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

export type ProviderCashTxns = {
  txns: ProviderTxn[];
  skippedUnkeyed: number;
  /** Shorthand for "at least one listing stopped short of the end". */
  truncated: boolean;
  /** Per kind: the listing reached a page that said has_more === false. */
  complete: { charge: boolean; refund: boolean };
  pagesRead: { charge: number; refund: number };
};

/**
 * Walk one provider listing to its end, or to `maxPages`, whichever comes first.
 *
 * `complete` is true ONLY when a page told us has_more === false. Exhausting the
 * cap, or being unable to advance, both return false — a caller that treats
 * "I stopped" as "there was nothing more" is exactly the bug this exists to fix.
 */
async function listPaged(
  list: (p: any) => Promise<{ data: any[]; has_more?: boolean }>,
  created: { gte: number }, pageSize: number, maxPages: number,
): Promise<{ objects: any[]; complete: boolean; pages: number }> {
  const objects: any[] = [];
  let startingAfter: string | undefined;
  let pages = 0;
  while (pages < maxPages) {
    const page = await list({ created, limit: pageSize, ...(startingAfter ? { starting_after: startingAfter } : {}) });
    pages++;
    const data = page.data ?? [];
    objects.push(...data);
    if (!page.has_more) return { objects, complete: true, pages };
    // Cursoring needs the last object's OWN id — the charge id, not the
    // payment_intent we key transactions by. A page that claims more but hands
    // back nothing to cursor from cannot be advanced, and re-requesting it would
    // spin forever against a live provider, so stop and report the gap.
    const last = data[data.length - 1]?.id;
    if (typeof last !== 'string' || !last) return { objects, complete: false, pages };
    startingAfter = last;
  }
  return { objects, complete: false, pages };
}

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
 * Bounded but no longer single-page. One page of 100 against a ledger window of
 * hundreds guaranteed a truncated provider sample, and a truncated sample is
 * indistinguishable from missing rows unless it is either finished or declared —
 * so this finishes the walk where it can (maxPages × pageSize) and declares it
 * where it cannot. Still capped: this runs behind an admin request, and an
 * unbounded provider walk on a request path is how a reconciliation becomes an
 * outage.
 *
 * DISPUTES ARE NOT LISTED, deliberately — see ProviderCoverage.kinds.
 */
export async function fetchProviderCashTxns(
  stripe: StripeCashLister, sinceMs: number,
  opts: { pageSize?: number; maxPages?: number } = {},
): Promise<ProviderCashTxns> {
  const created = { gte: Math.floor(sinceMs / 1000) };
  const pageSize = Math.min(Math.max(1, opts.pageSize ?? 100), 100);
  const maxPages = Math.min(Math.max(1, opts.maxPages ?? 10), 100);
  const [charges, refunds] = await Promise.all([
    listPaged((p) => stripe.charges.list(p), created, pageSize, maxPages),
    listPaged((p) => stripe.refunds.list(p), created, pageSize, maxPages),
  ]);
  const txns: ProviderTxn[] = [];
  let skippedUnkeyed = 0;
  for (const ch of charges.objects) {
    // Uncaptured or failed charges moved no money.
    if (ch.paid !== true || ch.status !== 'succeeded') continue;
    const ref = typeof ch.payment_intent === 'string' ? ch.payment_intent : ch.payment_intent?.id;
    if (!ref) { skippedUnkeyed++; continue; }
    // amount_captured, not amount: a partially captured charge moved the smaller
    // number, and that is the number the ledger row was written for.
    txns.push({ ref, cents: Number(ch.amount_captured ?? ch.amount ?? 0), kind: 'charge' });
  }
  for (const re of refunds.objects) {
    if (re.status !== 'succeeded') continue;
    if (!re.id) { skippedUnkeyed++; continue; }
    txns.push({ ref: re.id, cents: -Number(re.amount ?? 0), kind: 'refund' });
  }
  return {
    txns, skippedUnkeyed,
    truncated: !(charges.complete && refunds.complete),
    complete: { charge: charges.complete, refund: refunds.complete },
    pagesRead: { charge: charges.pages, refund: refunds.pages },
  };
}
