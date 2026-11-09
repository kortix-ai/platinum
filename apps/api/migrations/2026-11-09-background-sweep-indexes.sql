-- Two background sweeps read only the rows they use.
--
-- 1. volume_commits_kept_roots_idx: the volume sweep's walk of each volume's
--    kept commits (vol/gc.ts keptCommitsPageSql). It read every commit of a
--    volume along volume_commits_volume_created_idx and dropped the expired
--    and purged ones itself. Prod 2026-11-09 18:2x: 2.73 M rows (2 GB of heap), ~16% kept
--    (1% sample: 4,484 of 27,810); the walk was the database's biggest reader
--    from disk: 156 backend-samples in 60 one-second samples of IO-waiting
--    backends.
--
-- 2. host_commands_sbx_wake_idx: the auto-archive sweep's two per-box probes
--    (reconciler.ts autoArchiveCandidatesSql: a done unarchive, a start
--    attempted, within the box's window). Neither op set had a narrower index
--    than host_commands_sbx_idx (sandbox_id), so each probe read every command
--    of the box. Prod 2026-11-09, read-only EXPLAIN ANALYZE of one pass: 16.4 s,
--    2,916 + 450 buffers from disk for 29 boxes. 243 unarchives, 1,050
--    fetch_snaps and ~40k starts of ~850k rows: a small index.
--
-- Both tables exist (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction, after dropping an INVALID
-- copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commits_kept_roots_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commits_kept_roots_idx
    ON volume_commits (volume_id, created_at, id)
 WHERE expired_at IS NULL AND purged_at IS NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('host_commands_sbx_wake_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS host_commands_sbx_wake_idx
    ON host_commands (sandbox_id, op, created_at DESC)
 WHERE op IN ('sandbox.start', 'sandbox.resume', 'sandbox.fetch_snap', 'sandbox.unarchive');
