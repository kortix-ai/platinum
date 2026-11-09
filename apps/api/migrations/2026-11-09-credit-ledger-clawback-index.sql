-- credit_ledger: the admin payments list's clawback lookup.
--
-- Prod read-only EXPLAIN ANALYZE, 2026-11-09: listPayments (payments.ts) runs
-- clawbackLateral (paymentsSql.ts) once per payment. It filters
-- `org_id = p.org_id AND type IN ('refund', 'dispute')`, and the only index on
-- org_id is credit_ledger_org_time_idx, so each payment walked EVERY ledger row
-- of its org (Kortix's usage debits) to find a handful of refunds: 518 ms per
-- payment × 14 payments = 7.2 s, and the page's count query ran it again.
-- GET /internal/admin/payments took 2.9-14.9 s per load.
--
-- A partial index on the refund and dispute rows alone: a few rows, never
-- touched by the usage debits that make up the table, so it costs the hot write
-- path nothing.
--
-- `credit_ledger` is an existing, hot table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('credit_ledger_clawback_org_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_clawback_org_idx
    ON credit_ledger (org_id)
 WHERE type IN ('refund', 'dispute');
