-- host_commands: the create commands, by when they were enqueued.
--
-- The status page's provisioning SLI (status.ts computeComponents) counts the
-- last 15 minutes of create commands. host_cmd_created_idx gives it every
-- command of those 15 minutes, and three in four are not creates (the CI runners'
-- deletes, stops, starts, mount and volume ops): each is a heap fetch the
-- filter then throws away. Recent rows are spread over the whole 566 MB heap
-- (the retention purge frees space everywhere), so the fetches are random
-- cold reads. Prod 2026-11-04 15:17: 2,706 rows read, 2,089 filtered out,
-- 1,327 blocks from disk, 2.4 s, and 2.0-9.1 s in 38 of 117 one-second
-- pg_stat_activity samples; the sampler and the 15 s page cache run it about
-- ten times a minute across both control planes.
--
-- A partial index over the create ops reads only those rows; status and
-- sandbox_id are carried so a page that is all-visible needs no heap fetch.
--
-- `host_commands` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_create_ops_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_create_ops_created_idx
    ON host_commands (created_at) INCLUDE (status, sandbox_id)
 WHERE op IN ('sandbox.create', 'sandbox.restore_clone', 'sandbox.fork', 'sandbox.restore_from_backup');
