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
--
-- The build scans all of volume_commits, which outlasts the role's 30 s
-- statement_timeout on a large region (prod eu-west 2026-10-27: cancelled,
-- the deploy failed). The timeout is lifted for this session only, and an
-- INVALID index that a cancelled build left behind is dropped first, so the
-- IF NOT EXISTS below builds it again instead of skipping it forever.
SET statement_timeout = 0;
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_index_pending_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_index_pending_idx
    ON volume_commits (created_at)
 WHERE index_sha IS NULL;
RESET statement_timeout;
