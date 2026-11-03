-- host_commands (finished_at), finished rows only: "which commands finished in
-- this window?"
--
-- internalCosts.ts rollupHostCommandCosts asks it on every billing cycle, an
-- hour of finish time per step. With no index on finished_at, a window was
-- found by scanning created_at from two days before it up to now
-- (host_cmd_created_idx), every row fetched from a 436 MB heap (3.2 GB with
-- TOAST, ~58k rows a day). PROD 2026-11-02 14:22 onward: every rollup was
-- cancelled at the 30 s statement_timeout and the cursor stopped moving, while
-- each attempt held a request-pool connection for the full 30 s.
--
-- Finished rows only: the window predicate (finished_at > from) already
-- excludes NULL, so the planner can use the partial index and the live
-- commands (finished_at NULL) never enter it.
--
-- host_commands is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_finished_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_finished_idx
    ON host_commands (finished_at)
 WHERE finished_at IS NOT NULL;
