-- Two plain indexes on billing_usage_segments: started_at and created_at.
--
-- The billing sentinel (billingCutover.ts, every 60 s on the leader) and
-- alert-cron (every 2 min) read this table, 6.4M rows / 6 GB on prod, in two
-- ways no index served (prod 2026-10-28, read-only EXPLAIN + a 3-minute
-- pg_stat_activity sample, where both were active for most of the window):
--
--   * min(created_at), the start of dual writing, in uncoveredMeteredRows:
--     a parallel seq scan of the whole table on every tick. With an index it
--     is one end of a btree.
--   * the straddle check, `started_at < C AND settled_through >= C AND
--     settle_count > 1` (verifyCutover, alert-cron cutoverStraddling): the
--     planner walked all 483 MB of billing_usage_segments_sbx_time_idx, whose
--     leading column is sandbox_id, testing started_at on every entry.
--     Segments only began at the dual start, minutes before the boundary, so
--     `started_at < C` is a handful of rows; leading with started_at makes the
--     check a short range.
--
-- Both columns are written once, at insert, so neither index costs a HOT
-- update anything. The other half of the fix (the GREATEST bounds the planner
-- could not see through) is in the queries themselves.
--
-- Large table: CONCURRENTLY, so it lives here, applied by psql outside any
-- transaction; infra/scripts/apply-hand-migrations.sh lifts the role's 30 s
-- statement_timeout for the session and refuses to swap over an INVALID
-- index. IDEMPOTENT + expand-only. Recovery from an interrupted build: see
-- 2026-10-15-sandboxes-direct-tcp-index.sql.

CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_usage_segments_started_at_idx
    ON billing_usage_segments (started_at);

CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_usage_segments_created_at_idx
    ON billing_usage_segments (created_at);
