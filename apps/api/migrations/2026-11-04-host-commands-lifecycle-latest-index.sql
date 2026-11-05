-- host_commands: each sandbox's lifecycle commands, newest first.
--
-- The reconciler's stuck-transition pass (reconciler.ts selectStuckTransitionRows,
-- every tick) asks, for each sandbox in stopping/starting/resuming, for its
-- latest lifecycle command (latestCmdCte: op IN LIFECYCLE_OPS, ORDER BY
-- created_at DESC, id DESC LIMIT 1). host_commands_sbx_idx hands it EVERY
-- command of the sandbox, which it filters by op and sorts. A long-lived
-- Kortix box carries ~2,000 commands (mount, exec, expose, volume ops), and
-- most of them are not lifecycle ops. Prod 2026-11-04 15:40: 6 boxes
-- stopping, 2,001 rows read per box (1,828 removed by the op filter), 7,761
-- blocks from disk, 9.6 s; runs of up to 30 s seen at 14:31 and 14:46, all
-- in IO/DataFileRead.
--
-- With the ops and the order in the index, LIMIT 1 is one probe per box.
--
-- `host_commands` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_sbx_lifecycle_latest_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_sbx_lifecycle_latest_idx
    ON host_commands (sandbox_id, created_at DESC, id DESC)
 WHERE op IN ('sandbox.stop', 'sandbox.start', 'sandbox.resume', 'sandbox.resize_boot', 'sandbox.clone', 'sandbox.restore');
