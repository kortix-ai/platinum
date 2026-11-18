-- credit_ledger: the referral accrual's per-org cash scan.
--
-- referrals.ts reads one referred org's CASH rows (purchase, topup, refund,
-- dispute with a cash_delta_cents) that have no earning yet: after every cash
-- write, and for every referred org in the reconcile sweep. Those reads filter
-- on `type IN ('purchase', 'topup', 'refund', 'dispute')` and
-- `COALESCE(cash_delta_cents, 0) <> 0`. Neither existing org_id index serves
-- them: credit_ledger_org_time_idx walks every usage debit the org ever had to
-- find its few payments, and the tier index credit_ledger_cash_org_idx
-- (2026-07-26-cash-delta-index.sql, WHERE cash_delta_cents IS NOT NULL) is
-- unusable because the planner cannot prove a COALESCE implies IS NOT NULL. The
-- sweep does that walk once per referred org every 10 minutes
-- (credit_ledger_clawback_org_idx covers refunds and disputes only).
--
-- A partial index on the cash rows alone: a handful per org, never touched by
-- the usage debits that make up the table, so it costs the hot write path
-- nothing.
--
-- Its own name on purpose: credit_ledger_cash_org_idx is taken by the tier
-- index, and an IF NOT EXISTS under that name would be a silent no-op that
-- never builds this predicate (and its invalid-copy cleanup would drop and
-- rebuild the tier index with the wrong predicate).
--
-- `credit_ledger` is an existing, hot table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('credit_ledger_cash_type_org_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_cash_type_org_idx
    ON credit_ledger (org_id, created_at)
 WHERE type IN ('purchase', 'topup', 'refund', 'dispute');
