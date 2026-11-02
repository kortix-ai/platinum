-- Two partial indexes for the hourly volume retention pass (vol/gc.ts
-- retainVolume), which walks every live vold volume, 8 at a time.
--
-- Prod 2026-10-28: the pass had not succeeded since 2026-10-26 13:29. Per
-- volume it reads the volume's unpurged commits, and on a busy volume that is
-- tens of thousands of rows scattered over the heap: 18.5 s and 21,782 blocks
-- read from disk for a 35k-commit volume (EXPLAIN ANALYZE, read-only), past
-- the 30 s statement_timeout for the 41k one. The timeout aborted the pass
-- before its purge, so 94,695 expired commits waited, and the retry every
-- 15 minutes ran the same cold scans again.
--
--   * volume_commits_retention_idx carries every column that read needs, for
--     unpurged commits only (257k of 616k rows), so it is an index-only scan.
--   * volume_merge_jobs_volume_open_idx: the pin lookup asks for a volume's
--     pending, running or failed jobs. No index led with volume_id for that
--     set (the two partial ones split it), so each call was a seq scan of
--     volume_merge_jobs: 830 ms, times every volume, every pass.
--
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction;
-- infra/scripts/apply-hand-migrations.sh lifts the role's 30 s
-- statement_timeout for the session and refuses to swap over an INVALID
-- index. Each build first drops an INVALID copy of its own index (what an
-- interrupted concurrent build leaves, and what IF NOT EXISTS would otherwise
-- skip for ever). IDEMPOTENT + expand-only; a valid index makes it a no-op.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_retention_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_retention_idx
    ON volume_commits (volume_id) INCLUDE (id, seq, on_head, kind, created_at, expired_at)
 WHERE purged_at IS NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_merge_jobs_volume_open_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_merge_jobs_volume_open_idx
    ON volume_merge_jobs (volume_id)
 WHERE state IN ('pending', 'running', 'failed');
