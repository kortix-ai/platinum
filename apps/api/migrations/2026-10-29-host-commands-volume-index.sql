-- host_commands ((payload->>'volumeId'), op, created_at DESC), volume commands only.
--
-- Three volume paths look commands up by the volume id inside payload:
--   vol/mounts.ts   subimage dedupe  (op = 'volume.gateway.subimage', last hour)
--   vol/fastack.ts  flush_l2 busy    (op = 'volume.flush_l2', pending/in_progress)
--   vol/prewarm.ts  prewarm dedupe   (already narrowed by host_id + op)
-- No index covered payload->>'volumeId', so the first two were a parallel seq
-- scan of all of host_commands (237k rows, 190 MB heap on prod 2026-10-28) on
-- every call, and host_commands was the table read most from disk over the
-- database's lifetime.
--
-- Partial on volumeId IS NOT NULL: `payload->>'volumeId' = $1` implies it, so
-- the planner can use the index, and it holds only volume commands (~3.6k
-- rows on prod) instead of every command ever enqueued.
--
-- host_commands is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY, so it
-- lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_volume_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_volume_idx
    ON host_commands ((payload->>'volumeId'), op, created_at DESC)
 WHERE (payload->>'volumeId') IS NOT NULL;
