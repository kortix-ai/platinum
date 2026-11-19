-- host_commands: the template ops (and the gateway's mkrootfs) by time.
--
-- templatePrewarm.ts publishFreshTemplates reads the commands of the last
-- PUBLISH_WINDOW (2 h) whose op names a template, every 10 s pass. #2553 made
-- it filter by op instead of detoasting every payload, but the op is still
-- tested on the heap row of every command in the window: on prod
-- 2026-11-03, 30 minutes of it read 3,484 commands to keep 40 (1,777 pages
-- from disk, 1.1 s, read-only EXPLAIN ANALYZE), and the full 2 h ran 9.7 s on
-- a request-pool connection at 16:17 (IO/DataFileRead).
--
-- The predicate is the query's own, written the same way, so the planner
-- can prove it from the query's literal text: a few hundred rows of index.
--
-- `host_commands` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_template_ops_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_template_ops_created_idx
    ON host_commands (created_at)
 WHERE (op LIKE 'template.%' OR op = 'volume.gateway.mkrootfs');
