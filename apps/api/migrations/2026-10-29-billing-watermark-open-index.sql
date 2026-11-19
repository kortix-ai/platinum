-- sandbox_billing_watermark (sandbox_id) WHERE finalized_at IS NULL, for the
-- reconciler's watermark close-out sweeps (reconciler.ts,
-- closeDeletedWatermarks), which run every 10 s cycle.
--
-- Both sweeps ask "which OPEN watermarks belong to a deleted sandbox?", and the
-- answer is almost always none: the delete's own flush finalizes the watermark.
-- Proving that joined every deleted sandbox (97k on prod, 25k in the last day),
-- each a cold heap row and its metadata, and on prod 2026-10-28 both queries hit
-- the 30 s statement_timeout on every cycle while closing nothing. The sweeps
-- now take their candidates from this index and the deletion ledger's
-- sbx_del_sandbox_idx, both index-only, and read sandbox rows only for the
-- survivors.
--
-- CONCURRENTLY, so this lives in the hand lane, applied by psql outside any
-- transaction, after dropping an INVALID copy an interrupted build would
-- leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandbox_billing_watermark_open_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandbox_billing_watermark_open_idx
    ON sandbox_billing_watermark (sandbox_id)
 WHERE finalized_at IS NULL;
