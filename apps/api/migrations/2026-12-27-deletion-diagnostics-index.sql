-- Bounded admin deletion diagnostics scan the ledger by recorded time.
-- Build outside db:migrate, after its snapshot marker and before the deploy.
-- CONCURRENTLY avoids blocking deletion-ledger writers. An interrupted build's
-- INVALID index must be removed before IF NOT EXISTS can safely resume.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sbx_del_recorded_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sbx_del_recorded_idx
    ON sandbox_deletions (recorded_at DESC NULLS LAST, id DESC NULLS LAST);
