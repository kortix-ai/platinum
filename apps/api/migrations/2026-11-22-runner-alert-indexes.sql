-- The runner alert checks (scripts/alert-cron.ts) find their few rows without
-- reading every job, VM or spawn failure an org has ever had.
--
-- alert-cron runs every 2 minutes and asks across all orgs. runner_jobs and
-- runner_vms grow by one row per GitHub Actions job and are never pruned; the
-- indexes they have lead with org_id, so a fleet-wide question was a scan of
-- the whole table:
--
-- 1. runner_jobs_queued_created_idx: runnerQueueStuck and runnerQueueDetail,
--    the jobs still queued. A handful at any moment out of every job run.
--
-- 2. runner_vms_live_created_idx: runnerVmsLeaked, the VMs in a live state
--    (runners/vm.ts LIVE_STATES). At most the orgs' runner caps.
--
-- 3. runner_spawn_failures_spawn_failed_idx: runnerSpawnFailed, failed spawns
--    by time. Label refusals (one row per refused job, job_id set) are left out.
--
-- These tables exist (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction, after dropping an INVALID
-- copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_jobs_queued_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS runner_jobs_queued_created_idx
    ON runner_jobs (created_at)
 WHERE status = 'queued';

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_vms_live_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS runner_vms_live_created_idx
    ON runner_vms (created_at)
 WHERE state IN ('creating', 'booting', 'idle', 'busy', 'reaping');

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_spawn_failures_spawn_failed_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS runner_spawn_failures_spawn_failed_idx
    ON runner_spawn_failures (failed_at)
 WHERE job_id IS NULL;
