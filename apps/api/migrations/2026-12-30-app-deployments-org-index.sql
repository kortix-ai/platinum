-- The releases of all apps of an organization, newest first: GET /v1/apps/deployments (src/apps/list.ts) reads a page of
-- them from this index, and no longer every release that the organization has.
--
-- Built outside db:migrate, after its marker (0308) and before the deploy. CONCURRENTLY, so no write to app_deployments
-- waits for it. What an interrupted build left INVALID goes first, or IF NOT EXISTS would keep it.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('app_deployments_org_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS app_deployments_org_idx
    ON app_deployments (org_id, created_at, id);
