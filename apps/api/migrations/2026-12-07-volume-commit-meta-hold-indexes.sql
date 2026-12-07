-- volume_commit_meta: the rows the held-metadata verifier is due to check, and the rows a check found
-- lost (src/vol/meta.ts verifyHeldMeta). Both partial, so each holds only those rows. drizzle
-- 0247_volume_commit_meta_hold added the columns and records these indexes in its snapshot.
--
-- volume_commit_meta exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by
-- psql outside any transaction after db:migrate, after dropping an INVALID copy an interrupted build
-- would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commit_meta_check_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commit_meta_check_idx
    ON volume_commit_meta (check_at)
 WHERE check_at IS NOT NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commit_meta_lost_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commit_meta_lost_idx
    ON volume_commit_meta (lost_at)
 WHERE lost_at IS NOT NULL;
