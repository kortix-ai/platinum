-- host_commands: finished cas.gc commands by finish time, with host and status.
--
-- alert-cron's casGcStuckHosts asks "which ready host failed cas.gc 3+ times
-- in the last 12 h and never succeeded?" on every run. cas.gc is a sliver of
-- host_commands (888 of ~575k rows on prod 2026-11-03, 30 in a 12 h window),
-- so the planner walked host_commands_finished_idx over every command that
-- finished in those 12 hours and fetched each one from the heap to test op:
-- read-only EXPLAIN ANALYZE on prod 2026-11-03, 43,789 rows removed by the op
-- filter, 42,017 buffers (15,155 from disk), 19,777 ms. [db-blockers] caught
-- it as the longest statement at 13:04 and 14:15 while chunk-manifests calls
-- timed out beside it.
--
-- Partial on op = 'cas.gc' and keyed on finished_at, so the window is an index
-- range over those rows only; host_id and status are included, so the count is
-- an index-only scan (heap visits only for rows not yet all-visible).
--
-- host_commands is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_cas_gc_finished_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_cas_gc_finished_idx
    ON host_commands (finished_at) INCLUDE (host_id, status)
 WHERE op = 'cas.gc' AND finished_at IS NOT NULL;
