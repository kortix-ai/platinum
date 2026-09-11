-- sandbox_billing_watermark: make the settlement update HOT.
--
-- MEASURED, not theorised. On a 700-sandbox rig after 16 sampler cycles:
--
--   billing_usage_segments      11270 updates / 11270 HOT  = 100.0%   (fillfactor 50)
--   sandbox_billing_watermark   11200 updates /   944 HOT  =   8.4%   (fillfactor 100)
--
-- This is the hottest row in the system: EVERY settlement updates it, whatever
-- the write mode. The only index on it is the primary key on sandbox_id, which
-- no settlement ever writes, so all of those updates are HOT-ELIGIBLE already —
-- the 91.6% that miss do so purely because a page filled to 100% has nowhere to
-- put the new tuple version. Each miss writes a new index entry and grows the
-- heap, which is the same time-driven growth billing_usage_segments was created
-- to remove, on the table that feeds it.
--
-- 0074 set fillfactor on the new table and left this one alone. That was the
-- omission: the compact writer made this table hotter (it added open_ver and
-- seg_writer_at to the same UPDATE) without giving it room.
--
-- LIMITS OF THIS CHANGE, stated plainly: ALTER ... SET (fillfactor) does NOT
-- rewrite existing pages. Pages already packed at 100% keep their density until
-- their tuples move; only newly filled pages honour the setting. Expect the
-- ratio to climb over hours, not instantly. A VACUUM FULL would fix it now and
-- takes an ACCESS EXCLUSIVE lock on the billing hot path, so it is deliberately
-- NOT done here — it is an operator decision for a maintenance window.
--
-- This file is in the hand-applied lane because the table is hot: the lane runs
-- outside a transaction with psql. The ALTER itself is a catalogue change and
-- takes a brief lock, not a rewrite.
ALTER TABLE sandbox_billing_watermark SET (
  fillfactor = 50,
  -- The default 20% scale factor on a table whose live set is one row per live
  -- sandbox means autovacuum waits for hundreds of dead tuples that a HOT
  -- workload should never accumulate, then finds nothing to do. Wake it early
  -- and cheaply so a transient ramp (a long-lived snapshot blocks pruning)
  -- cannot persist.
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 500,
  autovacuum_analyze_scale_factor = 0.05,
  autovacuum_analyze_threshold = 500
);
--> statement-breakpoint
-- The period accumulators take one upsert per (org|user, period) per settlement
-- batch. Same argument, smaller table.
ALTER TABLE billing_usage_period_org SET (
  fillfactor = 70, autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 200
);
--> statement-breakpoint
ALTER TABLE billing_usage_period_user SET (
  fillfactor = 70, autovacuum_vacuum_scale_factor = 0.05, autovacuum_vacuum_threshold = 200
);
