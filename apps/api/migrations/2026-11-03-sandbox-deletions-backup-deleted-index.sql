-- sandbox_deletions: deletions of sandboxes that had a backup, by deletion time.
--
-- alert-cron's restorableDestroyed and destroyedDetail ask "which deletions in
-- the last 60 minutes destroyed a sandbox that had a backup?" on every run
-- (every 2 minutes). sandbox_deletions had no index on deleted_at, so each
-- asked with a parallel seq scan of the whole ledger: read-only EXPLAIN ANALYZE
-- on prod 2026-11-03, 198k rows, 30,794 buffers (28,542 from disk), 955 ms,
-- twice a run. Two prod snapshots of pg_statio 458 s apart: 24 seq scans and
-- 241,973 heap blocks read from disk on this table, 14.5% of every block the
-- database read in that window.
--
-- Partial on had_backup (13,511 of 198,219 rows on prod) and keyed on
-- deleted_at, so the hour is an index range over a few rows (3 in the hour
-- measured) whose heap rows answer the rest of the predicate.
--
-- sandbox_deletions is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sbx_del_backup_deleted_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sbx_del_backup_deleted_idx
    ON sandbox_deletions (deleted_at)
 WHERE had_backup;
