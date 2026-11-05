-- sandboxes: three small partial indexes for the storage-leak reapers
-- (src/storageLeakReap.ts), so none of them reads the sandboxes heap to find
-- its few rows. Prod 2026-11-05: ~250k rows, a 381 MB heap against a 335 MB
-- buffer cache, and an I/O-bound database.
--
-- 1. sandboxes_deleted_objects_idx: soft-deleted rows that still hold a
--    backup or archive key, by deletion time. reapUnrestorableTombstones walks
--    it in (deleted_at, id) order and stops at its grace cutoff. Every row it
--    reaps leaves the index (its keys are nulled), so in steady state it holds
--    about one grace window of deletions plus the recoverable tombstones that
--    keep their objects for the purge window. ~6.7k rows on prod today.
-- 2. sandboxes_archived_backup_tarball_idx: archived, live rows holding BOTH a
--    backup and an archive tarball (reapArchivedBackupsBehindTarball). 1,224
--    legacy-ref rows on prod today; each leaves the index when reaped.
-- 3. sandboxes_foreign_object_key_idx: rows whose backup or archive key does
--    NOT end in their own id. The host writes <prefix>/backups/<id>.tar.zst and
--    <prefix>/archives/<id>.tar.zst, so these are the only rows that can name
--    another sandbox's object (orphanBackups.ts: 2 such rows on prod in August,
--    restore/fork lineage). Both reapers read the whole index once per pass and
--    never delete a key one of its rows names. Near-empty by construction.
--    THE PREDICATE MUST STAY BYTE-IDENTICAL to FOREIGN_OBJECT_KEY in
--    src/storageLeakReap.ts, or the planner cannot use the index and the read
--    becomes a heap scan (storageLeakReap.test.ts guards this).
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_deleted_objects_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_deleted_objects_idx
    ON sandboxes (deleted_at, id)
 WHERE deleted_at IS NOT NULL
   AND (backup_s3_key IS NOT NULL OR archive_s3_key IS NOT NULL);

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_archived_backup_tarball_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_archived_backup_tarball_idx
    ON sandboxes (created_at, id)
 WHERE state = 'archived'
   AND deleted_at IS NULL
   AND backup_s3_key IS NOT NULL
   AND archive_s3_key IS NOT NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_foreign_object_key_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_foreign_object_key_idx
    ON sandboxes (id)
 WHERE (backup_s3_key IS NOT NULL AND right(backup_s3_key, length(id) + 9) <> '/' || id || '.tar.zst') OR (archive_s3_key IS NOT NULL AND right(archive_s3_key, length(id) + 9) <> '/' || id || '.tar.zst');
