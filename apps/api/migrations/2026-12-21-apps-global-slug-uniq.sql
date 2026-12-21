-- apps_live_slug_uniq: one live app per slug across every org, in the database.
--
-- An app's URL is <slug>.<apps domain> and carries no org, while apps_org_slug_uniq (drizzle) is per org. The create
-- route refuses a slug another org holds, but two orgs claiming the same new slug in the same instant both passed that
-- check, and the URL then routed nowhere (sandboxProxy.ts refuses an ambiguous slug). With this index the second insert
-- fails 23505 and gets a 409. lower(slug): host names have no case. apps_org_slug_uniq stays (expand-only).
--
-- Live duplicates from before have to go first. The oldest live row of each slug (created_at, id) keeps it: that is the
-- one that held the name first. Every other gets its slug, lowercased and cut to 54 characters with no trailing hyphen,
-- plus '-' and the last 8 characters of its id: at most 63, one DNS label. A new name obeys what the create route does
-- (api/apps.ts): not a live app's slug, and not one another org deleted in the last SLUG_HOLD_DAYS (30). When a new name
-- is taken, nothing is renamed or built: the file fails and lists the slugs for a person to settle.
--
-- The table is locked against writes while names are chosen, so an app cannot be deleted, created or renamed under the
-- choice. Only a database that has duplicates takes the lock, for one short statement each side of it, and it gives up
-- after 3 s of waiting. With the index in place there is never a duplicate, so every later run only reads.
--
-- apps is a GLOBAL table (src/db/ownership.ts): a region holds a replicated copy. Nothing here runs on a copy. A rename
-- there would fork it from the home database, and a unique index there before the home database has its own would stop
-- replication of every global table at the first duplicate. The home database's index already covers what it sends.
--
-- apps exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by psql outside any transaction
-- after db:migrate, after dropping an INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('apps_live_slug_uniq')
   AND NOT i.indisvalid
\gexec
DO $$
DECLARE
  left_over text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_subscription_rel WHERE srrelid = 'apps'::regclass) THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM apps WHERE deleted_at IS NULL GROUP BY lower(slug) HAVING count(*) > 1) THEN RETURN; END IF;
  PERFORM set_config('lock_timeout', '3s', true);
  LOCK TABLE apps IN SHARE ROW EXCLUSIVE MODE;
  WITH ranked AS (
    SELECT id, org_id, rtrim(left(lower(slug), 54), '-') || '-' || lower(right(id, 8)) AS renamed,
           row_number() OVER (PARTITION BY lower(slug) ORDER BY created_at, id) AS n
      FROM apps
     WHERE deleted_at IS NULL
  )
  UPDATE apps a
     SET slug = r.renamed, updated_at = now()
    FROM ranked r
   WHERE a.id = r.id AND r.n > 1
     AND NOT EXISTS (
       SELECT 1 FROM apps o
        WHERE lower(o.slug) = r.renamed
          AND (o.deleted_at IS NULL OR (o.org_id <> r.org_id AND o.deleted_at > now() - interval '30 days')));
  SELECT string_agg(slug, ', ' ORDER BY slug) INTO left_over
    FROM (SELECT lower(slug) AS slug FROM apps WHERE deleted_at IS NULL GROUP BY 1 HAVING count(*) > 1) d;
  IF left_over IS NOT NULL THEN
    RAISE EXCEPTION 'apps_live_slug_uniq: more than one live app has the slug %, and the name one would move to is taken. Rename or delete one by hand, then run this again.', left_over;
  END IF;
END $$;
SELECT 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS apps_live_slug_uniq
    ON apps (lower(slug))
 WHERE deleted_at IS NULL'
 WHERE NOT EXISTS (SELECT 1 FROM pg_subscription_rel WHERE srrelid = 'apps'::regclass)
\gexec
