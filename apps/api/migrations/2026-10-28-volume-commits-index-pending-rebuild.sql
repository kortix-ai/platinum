-- Rebuilds volume_commits_index_pending_idx (2026-10-27-volume-commits-index-
-- pending.sql) where that build was cancelled.
--
-- The build scans all of volume_commits, which outlasts the role's 30 s
-- statement_timeout on a large region (prod eu-west 2026-10-27: cancelled,
-- the deploy failed). A cancelled CREATE INDEX CONCURRENTLY leaves an INVALID
-- index, which the earlier file's IF NOT EXISTS then skips on every later run.
-- Here the timeout is lifted for this session only, an INVALID copy is dropped,
-- and the index is built again. Applied by psql outside any transaction.
-- IDEMPOTENT + expand-only; a valid index makes this a no-op.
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
