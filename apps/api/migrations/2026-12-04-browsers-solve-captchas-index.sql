-- browsers: the solve_captchas browsers an org created in the last hour, deleted ones included.
--
-- A create with solve_captchas counts them under a lock per org before its insert
-- (browsers/service.ts solveCaptchasCap): org_id = $1 AND solve_captchas AND created_at > now() -
-- 1 hour. browsers_org_created_idx holds only live rows, so without this the count reads the
-- table. This index holds only the browsers created with solve_captchas (none before the column,
-- drizzle 0227_browser_solve_captchas, which the drizzle lane applies first).
--
-- `browsers` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY, so it lives here,
-- applied by psql outside any transaction, after dropping an INVALID copy an interrupted build
-- would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('browsers_org_solve_captchas_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS browsers_org_solve_captchas_idx
    ON browsers (org_id, created_at)
 WHERE solve_captchas;
