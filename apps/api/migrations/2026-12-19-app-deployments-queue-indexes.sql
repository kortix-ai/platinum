-- The apps deploy queue (drizzle 0263, src/apps/worker.ts).
--
-- app_deployments_one_active: one running deploy per app, held by the database. The queue also starts a deploy
-- only under the app's advisory lock; this is the backstop for anything that does not go through it.
-- app_deployments_due_idx: the rows that need work now or later (run_at is NULL on every settled release).
--
-- Nothing enforced the first one before, so an app can have two rows mid-deploy, which would leave the unique
-- build INVALID. All but the newest are closed first. Their deploy ran inside one process and writes its end
-- guarded on 'building'/'booting', so it finds its row closed and stops. With the index in place there is never
-- such a pair, so on every later run the UPDATE matches nothing.
--
-- app_deployments exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by psql outside
-- any transaction after db:migrate, after dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid IN (to_regclass('app_deployments_one_active'), to_regclass('app_deployments_due_idx'))
   AND NOT i.indisvalid
\gexec
UPDATE app_deployments d
   SET status = 'failed', error_message = COALESCE(error_message, 'replaced by a newer deploy of the same app')
 WHERE d.status IN ('building', 'booting')
   AND EXISTS (SELECT 1 FROM app_deployments n
                WHERE n.app_id = d.app_id AND n.status IN ('building', 'booting', 'checking') AND n.seq > d.seq);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS app_deployments_one_active
    ON app_deployments (app_id)
 WHERE status IN ('building', 'booting', 'checking');
CREATE INDEX CONCURRENTLY IF NOT EXISTS app_deployments_due_idx
    ON app_deployments (run_at)
 WHERE run_at IS NOT NULL;
