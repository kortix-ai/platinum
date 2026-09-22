-- Fleet-wide usage readers (/metrics, Finance, and OpenMeter) select native
-- request receipts by time. The existing org-leading index provides no direct
-- time-range lookup across organizations.
--
-- This table is written on request settlement paths. Keep the build concurrent
-- and in this hand-applied lane: drizzle migrations run in one transaction, in
-- which CREATE INDEX CONCURRENTLY is illegal, while a plain build blocks writers.
-- The predicate is immutable receipt identity; quantity is deliberately absent
-- from both the key and predicate so settlement updates remain HOT-eligible.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an INVALID
-- index that a later IF NOT EXISTS silently skips. Before re-running, check:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- If billing_request_watermarks_native_ts is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS billing_request_watermarks_native_ts;
-- then re-run this file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_request_watermarks_native_ts
  ON billing_request_watermarks (ts)
  WHERE NOT rows_enabled;
