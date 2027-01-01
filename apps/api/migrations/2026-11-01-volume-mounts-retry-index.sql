-- volume_mounts (retry_at), live held mounts only.
--
-- The optional-mount retry loop (vol/optionalMounts.ts retryHeldMounts) reads
-- the mounts the control plane holds every few seconds: retry_at IS NOT NULL
-- AND unmounted_at IS NULL. volume_mounts keeps every ended row, so without
-- an index that read is a scan of the whole table. The partial index holds
-- only held, live rows: zero on a fleet where no optional mount failed.
--
-- volume_mounts is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_retry_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_retry_idx
    ON volume_mounts (retry_at)
 WHERE retry_at IS NOT NULL AND unmounted_at IS NULL;
