-- sandboxes: live rows by state, with their org, for counting.
--
-- The admin panel's capacity.json counts every live sandbox by state
-- (admin.ts, 'admin:capacity:states'). With random_page_cost 1.1 on prod the
-- planner walked sandboxes_created_idx and fetched each row from the heap out
-- of order: read-only EXPLAIN ANALYZE 2026-11-03, 67,052 rows, 69,535
-- buffers (35,180 from disk), 21,158 ms. pg_stat_activity caught two of these
-- with top-orgs.json while GETs stalled 13:34-13:36 (to 30 s).
--
-- state is the key the count groups by and org_id is included for its filter,
-- so the count is an index-only scan of the live rows (the heap is 99.9%
-- all-visible). Both columns are already indexed elsewhere (sbx_org_state_idx,
-- sbx_host_state_idx), so updates that were not HOT-eligible stay that way.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_live_state_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_state_idx
    ON sandboxes (state) INCLUDE (org_id)
 WHERE deleted_at IS NULL;
