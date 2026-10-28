-- ptxp-v2 P1: the late-index reconciler (src/vol/lateIndex.ts) finds the few
-- commits accepted without their file index (index_sha NULL) by age.
--
-- Lives here rather than in drizzle/migrations/ because a plain CREATE INDEX
-- holds a write-blocking lock on `volume_commits` (every commit inserts a row)
-- for the whole build, and CONCURRENTLY is illegal inside the transactional
-- drizzle migrator. This dir is applied by psql outside any transaction.
-- IDEMPOTENT + expand-only; safe to re-run. drizzle/migrations/0157 carries
-- only the snapshot entry for the schema.ts declaration.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later IF NOT EXISTS silently skips. Check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   DROP INDEX CONCURRENTLY IF EXISTS volume_commits_index_pending_idx;
--   -- then re-run this file.
--
-- Until it exists the reconciler's pass is slower, nothing else changes.
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_index_pending_idx
    ON volume_commits (created_at)
 WHERE index_sha IS NULL;
