-- sandboxes: the live rows per host, with their state.
--
-- The admin panel's host list (cluster.ts GET /hosts) counts every host's
-- live sandboxes in a correlated subquery, and the region roll planner counts
-- each host's running ones the same way. With no index on the live rows by
-- host, each count reads the heap row of every sandbox the host ever held to
-- test deleted_at: prod 2026-11-03, ~67k live rows (mostly stopped) in a
-- 363 MB heap, 11k heap rows per host. Opening the panel at 21:2x took 14.5 s,
-- 17.8 s, then 35 s (statement timeout, 503), and its statements were
-- reported ten times by [db.silent] holding request-pool connections in
-- IO/AioIoCompletion.
--
-- With host_id and state in a partial index over the live rows, both counts
-- are index-only.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_live_host_state_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_host_state_idx
    ON sandboxes (host_id, state)
 WHERE deleted_at IS NULL;
