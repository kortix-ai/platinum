-- The indexes on apps for the previews of pull requests (the columns: drizzle's app_previews, src/apps/schema.ts).
--
-- apps_live_preview_uniq: one live preview per app and pull request, held by the database. What makes previews looks
-- first, under a lock; this is the backstop for anything that does not.
-- apps_previews_repository_idx: the apps whose owner chose previews, by the code host's number for their repository.
-- Each message about a pull request asks for them.
--
-- apps is a GLOBAL table (src/db/ownership.ts): a region holds a replicated copy, and nothing here runs on a copy. No
-- one looks for previews there, and a unique index on a copy can stop the replication of every global table
-- (2026-12-21-apps-global-slug-uniq.sql). Nor does anything run while an index of apps is being built: two such builds
-- on one table deadlock. Every deploy runs this file, so the next one makes what is missing.
--
-- apps exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by psql outside any transaction
-- after db:migrate, after dropping an INVALID copy an interrupted build left. IDEMPOTENT + expand-only.

SELECT NOT EXISTS (SELECT 1 FROM pg_subscription_rel WHERE srrelid = 'apps'::regclass)
   AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index
                    WHERE datname = current_database() AND relid = 'apps'::regclass) AS build
\gset
\if :build
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid IN (to_regclass('apps_live_preview_uniq'), to_regclass('apps_previews_repository_idx'))
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS apps_live_preview_uniq
    ON apps (preview_of, preview_repository, preview_number)
 WHERE preview_of IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS apps_previews_repository_idx
    ON apps ((previews->'repo'->>'repositoryId'))
 WHERE previews IS NOT NULL AND deleted_at IS NULL;
\endif
