-- Deleting a hosted agent session asks whether another session (a fork) still
-- names each of its blobs' objects. Built outside db:migrate, so the table's
-- writers are not blocked. An interrupted build's INVALID index must be removed
-- before IF NOT EXISTS can resume it.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('agent_session_blobs_key_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS agent_session_blobs_key_idx
    ON agent_session_blobs (storage_key);
