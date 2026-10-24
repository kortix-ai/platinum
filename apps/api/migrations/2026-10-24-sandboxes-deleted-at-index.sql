-- Retention's unchanged DELETE checks all non-null deleted_at values before
-- applying its recoverability/system-destroyed 30/90-day CASE predicate.
-- Keep every tombstone in this sparse index; do not precompute retention or
-- restrict organization, state, runtime, backup metadata, or child associations.
-- Keep the shipped parent-FK, live-inventory and Worker-serving indexes.
-- Tombstone/restore edges pay B-tree maintenance; live rows occupy no entries.
--
-- Run on the direct endpoint outside the transactional Drizzle migrator.
-- IF NOT EXISTS cannot repair an interrupted INVALID build: inspect
-- pg_index.indisvalid/indisready, drop only the invalid index CONCURRENTLY,
-- then rerun this file. Never routinely drop a valid serving index.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_deleted_at_idx
    ON sandboxes (deleted_at)
 WHERE deleted_at IS NOT NULL;
