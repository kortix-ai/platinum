-- apps_live_slug_uniq: one live app per slug across every org, in the database.
--
-- An app's URL is <slug>.<apps domain> and carries no org, while apps_org_slug_uniq (drizzle) is per org. The create
-- route refuses a slug another org holds, but two orgs claiming the same new slug in the same instant both passed that
-- check, and the URL then routed nowhere (sandboxProxy.ts refuses an ambiguous slug). With this index the second insert
-- fails 23505 and gets a 409. lower(slug): host names have no case. apps_org_slug_uniq stays (expand-only).
--
-- Live duplicates from before stop the file, which lists each slug with its apps. Renaming one here would change a
-- public URL, and nothing in the rows says whose it is: a person settles it, then runs this again. Nothing is written.
--
-- apps is a GLOBAL table (src/db/ownership.ts): a region holds a replicated copy, and nothing here runs on a copy. A
-- unique index there before the home database has its own would stop replication of every global table at the first
-- duplicate. The home database's index already covers what it sends.
--
-- apps exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by psql outside any transaction
-- after db:migrate, after dropping an INVALID copy an interrupted build left. One being built right now is neither
-- dropped nor asked for again: two such builds on one table deadlock.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('apps_live_slug_uniq')
   AND NOT i.indisvalid
   AND NOT EXISTS (SELECT 1 FROM pg_stat_progress_create_index p WHERE p.index_relid = i.indexrelid)
\gexec
DO $$
DECLARE
  taken text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_subscription_rel WHERE srrelid = 'apps'::regclass) THEN RETURN; END IF;
  SELECT string_agg(format('%s (%s)', slug, ids), '; ' ORDER BY slug) INTO taken
    FROM (SELECT lower(slug) AS slug, string_agg(id, ', ' ORDER BY created_at, id) AS ids
            FROM apps WHERE deleted_at IS NULL GROUP BY 1 HAVING count(*) > 1) d;
  IF taken IS NOT NULL THEN
    RAISE EXCEPTION 'apps_live_slug_uniq: these slugs have more than one live app: %. Rename or delete all but one of each by hand, then run this again.', taken;
  END IF;
END $$;
SELECT 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS apps_live_slug_uniq
    ON apps (lower(slug))
 WHERE deleted_at IS NULL'
 WHERE to_regclass('apps_live_slug_uniq') IS NULL
   AND NOT EXISTS (SELECT 1 FROM pg_subscription_rel WHERE srrelid = 'apps'::regclass)
\gexec
