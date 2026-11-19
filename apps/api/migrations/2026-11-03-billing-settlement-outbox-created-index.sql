-- billing_settlement_outbox (created_at): "which shipped rows are past the
-- retention horizon?", oldest first.
--
-- billingSettlementShip.ts pruneShippedSettlements asks it every hour, in
-- batches of 1,000. The only time index was the pending one (created_at WHERE
-- shipped_at IS NULL), so the read filtered shipped_at with a sequential scan
-- of the whole table per batch. PROD 2026-11-03 07:02: 3.84M rows, 1.17 GB
-- heap; two batches of 11-20 s each on the request pool, each re-sent by the
-- read hedge at 5 s, so four scans ran at once (pg_stat_activity samples,
-- read-only), to prune 1,655 rows.
--
-- created_at, not shipped_at: a row ships after it is recorded, so shipped
-- before the horizon implies created before it, and created_at never changes
-- once written.
--
-- billing_settlement_outbox is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_settlement_outbox_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_settlement_outbox_created_idx
    ON billing_settlement_outbox (created_at);
