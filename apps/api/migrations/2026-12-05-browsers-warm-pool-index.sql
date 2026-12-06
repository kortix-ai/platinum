-- browsers: the rows waiting in an org's warm pool (browsers/warmPool.ts), undeleted.
--
-- A create of a granted org claims one by (org_id, pool_key) (warmPool.ts claimPooled), and the
-- region leader's keeper lists them all every few seconds (pooledRows). Only pooled rows are in it
-- (pool_key is cleared at the claim), so it stays a few rows per granted org whatever the table's
-- size; without it both read the table. The column is drizzle 0238_browser_warm_pool, which the
-- drizzle lane applies first.
--
-- `browsers` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY, so it lives here,
-- applied by psql outside any transaction, after dropping an INVALID copy an interrupted build
-- would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('browsers_org_pool_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS browsers_org_pool_idx
    ON browsers (org_id, pool_key)
 WHERE pool_key IS NOT NULL AND deleted_at IS NULL;
