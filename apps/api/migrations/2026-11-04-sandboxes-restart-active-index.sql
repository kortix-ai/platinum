-- sandboxes: the rows with a restart in progress.
--
-- The reconciler's restart pass (boxRestart.ts advanceRestarts, every tick)
-- looks for sandboxes whose metadata.restart.phase is 'stopping' or
-- 'starting'. Nothing indexed that, so each tick read the whole sandboxes heap
-- and detoasted every row's metadata to find, almost always, none. Prod
-- 2026-11-04 from the 09:31 deploy: Seq Scan on sandboxes, 235,645 rows
-- removed, 106k buffers (45k read from disk), 1.9 s quiet and ~10 s under
-- load. It ran in 48 of 63 one-second samples of pg_stat_activity, and
-- sandboxes became the database's biggest disk read (19.8 MiB/s heap +
-- 5.5 MiB/s TOAST of 45 MiB/s), which slowed every create's writes.
--
-- A partial index over just those rows is empty when no restart is running,
-- and the pass reads nothing.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_restart_active_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_restart_active_idx
    ON sandboxes (id)
 WHERE (metadata->'restart'->>'phase') IN ('stopping', 'starting');
