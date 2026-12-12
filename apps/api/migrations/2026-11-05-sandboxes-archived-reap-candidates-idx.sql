-- sandboxes: the hourly storage-reclaim reapers' candidate pages, index-backed.
--
-- listArchiveReapCandidates (archiveTarballReap.ts) and
-- listArchivedBackupReapCandidates (storageReclaim.ts) both read
--   WHERE state = 'archived' AND deleted_at IS NULL AND <key> IS NOT NULL ...
--   ORDER BY created_at ASC LIMIT n
-- and the planner served them from sandboxes_live_state_idx: every one of the
-- ~66 k archived rows, fetched from the heap in index order and filtered down
-- to the ~1.5 k that hold a tarball or a backup. Prod 2026-11-05 13:35-19:18
-- they took 1-11 s; at 20:18 a cold cache took them to 22.8 s and the 30 s
-- statement timeout ("[storage-reclaim] pass failed"), holding a request-pool
-- connection the whole time. These partial indexes hold only the rows each
-- page can return, in the page's own order, so the read stops at its LIMIT.
--
-- The predicates are exactly the leading clauses both queries already carry,
-- so the planner can prove them. Existing table: CONCURRENTLY, outside any
-- transaction (src/db/lint-migrations.ts), after dropping an INVALID copy an
-- interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_archived_tarball_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_archived_tarball_idx
    ON sandboxes (created_at)
 WHERE state = 'archived'
   AND deleted_at IS NULL
   AND archive_s3_key IS NOT NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_archived_backup_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_archived_backup_idx
    ON sandboxes (created_at)
 WHERE state = 'archived'
   AND deleted_at IS NULL
   AND backup_s3_key IS NOT NULL;
