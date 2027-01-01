-- Browser profile accounts: the indexes of the two columns drizzle migration
-- 0233_browser_profile_accounts added (apps/api/src/browsers/schema.ts).
--
-- browser_profiles_org_external_uniq: one saved profile per (org, external_id). A create that
-- names an external_id already there answers that profile (browsers/profiles.ts createProfile);
-- this index is what makes two such creates at once converge on one row.
-- browser_profiles_exclusive_browser_idx: the profile a deleted browser held (browsers/
-- profileLease.ts releaseExclusive), without reading the org's profiles.
--
-- browser_profiles exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied
-- by psql outside any transaction after db:migrate, after dropping an INVALID copy an
-- interrupted build would leave. No row has either column set before 0221, so the builds cannot
-- collide. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid IN (to_regclass('browser_profiles_org_external_uniq'), to_regclass('browser_profiles_exclusive_browser_idx'))
   AND NOT i.indisvalid
\gexec
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS browser_profiles_org_external_uniq
    ON browser_profiles (org_id, external_id)
 WHERE external_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS browser_profiles_exclusive_browser_idx
    ON browser_profiles (exclusive_browser_id)
 WHERE exclusive_browser_id IS NOT NULL;
