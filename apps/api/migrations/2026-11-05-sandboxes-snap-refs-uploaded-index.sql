-- sandboxes: the live snapshots by publish time, for the S3 chunk sweep's
-- revalidation between full reads (casGC.ts liveSnapsSince).
--
-- The sweep re-reads the live set before every 500-key batch so a manifest
-- published mid-sweep cannot lose its chunks to the quarantine. Every one of
-- those re-reads was a sequential scan of the whole sandboxes heap (381 MB,
-- 1.5-8 s): prod 2026-11-05, 28 in ten minutes, 209k of the database's ~280k
-- disk block reads a minute (pg_statio_user_tables, 60 s delta), for the
-- sweep's whole 04:09-17:09 UTC window. Between full reads it now asks only
-- for what was published since its previous read, a range of this index.
--
-- The predicate is exactly the rows that carry snapshot refs, so the
-- `snap_refs_uploaded_at IS NULL` arm of the query (refs without a stamp,
-- none on prod) is a range of this index too, not every unsnapshotted row.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping
-- an INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_snap_refs_uploaded_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_snap_refs_uploaded_idx
    ON sandboxes (snap_refs_uploaded_at)
 WHERE deleted_at IS NULL
   AND (snap_refs_rootfs_key IS NOT NULL OR snap_refs_mem_key IS NOT NULL);
