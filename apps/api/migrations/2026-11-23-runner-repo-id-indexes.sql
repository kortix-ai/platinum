-- One row per GitHub repository id, for the runner tables drizzle migration
-- 0204_runner_repo_ids gave a repo_id column (apps/api/src/runners/schema.ts).
--
-- 1. runner_sticky_disks_org_repo_id_key_idx: one disk per (org, repository
--    id, key). 0204's fill keeps one disk per key, so this cannot collide.
-- 2. runner_repos_org_repo_id_key: one repos row per (org, repository id). A
--    rename merges rows by id (runners/service.ts), so duplicates should not
--    exist; if some do, the build is skipped here and the region leader builds
--    it once they are merged (runners/repoIdFill.ts ensureRepoIdIndex).
--
-- These tables exist (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction after db:migrate, after
-- dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_sticky_disks_org_repo_id_key_idx')
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS runner_sticky_disks_org_repo_id_key_idx
    ON runner_sticky_disks (org_id, repo_id, key)
 WHERE repo_id IS NOT NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('runner_repos_org_repo_id_key')
   AND NOT i.indisvalid
\gexec
SELECT 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS runner_repos_org_repo_id_key ON runner_repos (org_id, repo_id) WHERE repo_id IS NOT NULL'
 WHERE NOT EXISTS (
   SELECT 1 FROM runner_repos WHERE repo_id IS NOT NULL GROUP BY org_id, repo_id HAVING count(*) > 1)
\gexec
