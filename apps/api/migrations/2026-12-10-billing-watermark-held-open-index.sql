-- sandbox_billing_watermark (sandbox_id) WHERE held IS TRUE AND finalized_at IS
-- NULL, for the browsers' held-billing sweep (browsers/service.ts
-- startHeldBilling, heldBillingSql), which the region leader runs every minute:
--   SELECT b.id, b.sandbox_id, b.ready_at FROM browsers b
--     JOIN sandbox_billing_watermark w ON w.sandbox_id = b.sandbox_id
--    WHERE b.ready_at IS NOT NULL AND w.held IS TRUE AND w.finalized_at IS NULL
--    LIMIT 100
--
-- A held watermark is a starting browser's sandbox (billingHold.ts): a few
-- hundred rows at most, and the sweep's answer is almost always none. Without
-- this index the planner walked sandbox_billing_watermark_open_idx and fetched
-- every OPEN watermark from the heap to read `held`. Prod EU 2026-12-10 ~14:47
-- UTC: 78,205 open rows of 535k (248 MB heap), 12-19 s per run in
-- IO/DataFileRead, every minute, and on the background lane the 5 s hedge ran
-- a second copy beside it: 53 of 94 one-second pg_stat_activity samples.
--
-- Partial on the sweep's own predicate. `held` and `finalized_at` change once
-- per row (the hand-out lifts the hold, the close-out finalizes); the usage
-- sampler's per-minute UPDATEs touch neither, so they stay HOT.
--
-- sandbox_billing_watermark exists (src/db/lint-migrations.ts): CONCURRENTLY,
-- so this lives here, applied by infra/scripts/apply-hand-migrations.sh outside
-- any transaction, after dropping an INVALID copy an interrupted build would
-- leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandbox_billing_watermark_held_open_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandbox_billing_watermark_held_open_idx
    ON sandbox_billing_watermark (sandbox_id)
 WHERE held IS TRUE
   AND finalized_at IS NULL;
