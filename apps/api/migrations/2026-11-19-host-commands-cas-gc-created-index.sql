-- host_commands: cas.gc commands by creation time, with their host.
--
-- DELETE /v1/templates/:id (api/templates.ts evictRootfs) asks which ready
-- hosts were sent a cas.gc in the last TEMPLATE_DELETE_GC_COOLDOWN_MIN (30)
-- minutes, on every delete of a template that reached a host. The planner
-- walked host_cmd_created_idx over every command created in those 30 minutes
-- and fetched each from the heap to test op: read-only on prod 2026-11-19,
-- 992 ms for the 7 hosts it found, part of why an org deleting templates in a
-- loop saw deletes of 3-10.6 s (28 over 3 s of 819 in 12 h).
--
-- Partial on op = 'cas.gc' and keyed on created_at, so the window is an index
-- range over those rows only; host_id is included, so the read is index-only
-- (heap visits only for rows not yet all-visible). cas.gc is a sliver of
-- host_commands, so the index is small.
--
-- host_commands is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_cas_gc_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_cas_gc_created_idx
    ON host_commands (created_at) INCLUDE (host_id)
 WHERE op = 'cas.gc';
