-- host_commands: each sandbox's starts and archives, newest first.
--
-- A sandbox.start (sandbox.archive) completion asks "is this the sandbox's
-- newest start (archive)?" inside its transaction, with the sandbox row
-- locked FOR UPDATE (api/hosts.ts, OP_IS_START / OP_IS_ARCHIVE). With only
-- host_commands_sbx_idx (sandbox_id) and host_cmd_created_idx (created_at)
-- to choose from, the planner walks host_cmd_created_idx back from now,
-- testing every command of the fleet, until it meets this sandbox's. Read-only
-- EXPLAIN ANALYZE on prod 2026-11-03: 4,108 rows and 306 ms (418 buffers from
-- disk) for a start 1.7 h back; past a 40 s statement timeout for a sandbox
-- with no start (21,917 commands). A two-minute active-session sample the
-- same day caught this lookup in 48 of 240 samples, 45 of them on
-- DataFileRead.
--
-- Partial on the two ops (45,527 starts and 4,600 archives of ~575k rows on
-- prod) and keyed in the lookup's order, so the newest is one index descent.
-- The lookups name the op as a literal: a generic plan's `op = $1` could not
-- use this predicate.
--
-- host_commands is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_sbx_lifecycle_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_sbx_lifecycle_idx
    ON host_commands (sandbox_id, op, created_at DESC, id DESC)
 WHERE op IN ('sandbox.start', 'sandbox.archive');
