-- volume_merge_jobs (command_id) WHERE command_id IS NOT NULL.
--
-- A drive-mode merge completion (POST vol/merges/complete, vol/commits.ts
-- completeMerge) reads every job its command carried by command_id, done ones
-- included. No index led with command_id, so each call was a seq scan of
-- volume_merge_jobs (75k rows on prod 2026-10-28, 45 scans every 93 s). A
-- failed merge command (onMergeCommandFailed) asks for running jobs only and
-- can already use volume_merge_jobs_volume_open_idx. Jobs with no command
-- (pending, requeued, failed) are left out.
--
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_merge_jobs_command_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_merge_jobs_command_idx
    ON volume_merge_jobs (command_id)
 WHERE command_id IS NOT NULL;
