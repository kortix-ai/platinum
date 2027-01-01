-- host_commands (op, host_id) WHERE finished_at IS NULL: the commands still in
-- flight, by op.
--
-- Several sweeps ask "which commands of op X are still open?":
--   snapRepush.ts           open push_snap commands per host, every pass
--   hostCommandPolicy.ts    LIVE_BACKUP_CMDS, read by the backup scheduler and
--                           the reconciler's archive/backup gate
--   reconciler.ts           heavy ops in flight per org (archive, backup, ...)
--   reconciler.ts           archives and auto-deletes in flight per host
--   scheduler.ts            in-flight unarchives on one host
--   buildScheduler.ts       busy build slots on one host
--   drainArchiveBackpressure.ts  open archives on a draining host
--   vol/fastack.ts          a volume's flush_l2 still in flight
-- Each says finished_at IS NULL, which the index predicate needs: a status of
-- pending or in_progress alone does not let the planner prove it.
-- No index led with op or held only unfinished rows, so each one not narrowed
-- by host or volume was a parallel seq scan of all of host_commands (237k rows, 190 MB heap on prod 2026-10-28,
-- 99.5% of them finished) to find a handful of rows: ~50k blocks read a minute.
-- This index holds only the unfinished commands, so it stays a few pages; a
-- command leaves it when it finishes, in the same update that already moves it
-- in cmd_host_status_idx.
--
-- host_commands is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY, so it
-- lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_unfinished_op_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_unfinished_op_idx
    ON host_commands (op, host_id)
 WHERE finished_at IS NULL;
