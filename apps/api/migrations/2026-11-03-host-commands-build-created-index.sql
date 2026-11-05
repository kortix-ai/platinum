-- host_commands (created_at), build commands only: "which builds ran in this
-- window?"
--
-- buildScheduler.ts readLineageAvoidHosts asks it when a build is placed: the
-- last six hours of one lineage's builds, to keep it off a host where it keeps
-- failing. Builds are rare (27 of the 33,400 commands in those six hours), and
-- without this index the window was found through host_cmd_created_idx, every
-- command fetched from the heap to check its op. PROD 2026-11-03, read-only
-- EXPLAIN ANALYZE: 33,381 rows removed by the filter, 13,932 pages from disk,
-- 8.7 s; one placement at 13:54 UTC hit the 30 s statement timeout and placed
-- without the lineage's health.
--
-- The predicate is the literal BUILD_GATED_OPS list (buildOps.ts). The read
-- names the same literals (BUILD_GATED_OPS_LITERAL_SQL), which a generic plan
-- of a prepared statement can still match to this predicate; a bound list
-- cannot be. buildLineageIndex.test.ts keeps the two lists equal.
--
-- host_commands is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_build_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_build_created_idx
    ON host_commands (created_at)
 WHERE op IN ('template.build_from_image', 'template.build_from_spec', 'template.build_from_context', 'template.build_from_git');
