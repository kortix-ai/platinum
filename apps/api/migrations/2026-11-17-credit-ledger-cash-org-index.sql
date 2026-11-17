-- credit_ledger: the referral accrual's per-org cash scan.
--
-- referrals.ts reads one referred org's CASH rows (purchase, topup, refund,
-- dispute with a cash_delta_cents) that have no earning yet: after every cash
-- write, and for every referred org in the reconcile sweep. The only index on
-- org_id that covers purchases is credit_ledger_org_time_idx, so each read would
-- walk every usage debit the org ever had to find its few payments, and the
-- sweep does that once per referred org every 10 minutes
-- (credit_ledger_clawback_org_idx covers refunds and disputes only).
--
-- A partial index on the cash rows alone: a handful per org, never touched by
-- the usage debits that make up the table, so it costs the hot write path
-- nothing.
--
-- `credit_ledger` is an existing, hot table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('credit_ledger_cash_org_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_cash_org_idx
    ON credit_ledger (org_id, created_at)
 WHERE type IN ('purchase', 'topup', 'refund', 'dispute');
