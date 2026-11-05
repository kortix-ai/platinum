-- audit_events: the rows the per-org retention counts and trims, by org and
-- time, with their id.
--
-- The reconciler's audit retention (reconciler.ts) counts every org's rows to
-- find the orgs over their cap, then for each one ranks its rows newest first
-- and deletes past the cap. Both reads skip auth.admin_token_used, a column
-- audit_org_time_idx does not hold, so each row was fetched from the heap:
-- PROD 2026-11-03, read-only EXPLAIN ANALYZE:
--   - the per-org selector for an org at its 50,000-row cap: 50,444 rows walked
--     backward through audit_org_time_idx, 15,740 pages from disk, 23.8 s, to
--     find 444 rows to delete. Two orgs sit at that cap on every pass.
--   - the over-cap scan: a parallel seq scan of the 575 MB heap, 73,644 pages
--     from disk, 4.2 s.
-- The retention failed with the 30 s statement timeout at 09:40 and 14:51 UTC.
--
-- The predicate is the retention's own filter, so both reads are index-only
-- scans of the ~206k org rows (local A/B: 50,833 -> 306 buffers for the
-- selector, 26,406 -> 1,067 for the over-cap scan). Platform rows (org_id
-- NULL, 466k of 672k) never enter it.
--
-- audit_events is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('audit_org_live_time_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_org_live_time_idx
    ON audit_events (org_id, created_at) INCLUDE (id)
 WHERE org_id IS NOT NULL AND action <> 'auth.admin_token_used';
