-- volume_commit_uploads: every upload in time order, for the org stored-bytes
-- fast pass (vol/service.ts orgGrowthBound).
--
-- The org budget summed each counted volume's uploads since its sweep with one
-- probe of volume_commit_uploads_volume_created_idx per volume. Prod
-- 2026-11-04: Kortix has 2,326 counted volumes and ~87k uploads since its
-- sweep; the read was 80 ms warm and ~1 s cold (1,998 disk reads), in every
-- one of its volume writes (a create's new folder spent ~1 s in mkdirs) and
-- every GET /v1/volumes/limits (1-9 s).
--
-- The fast pass keeps an exact per-org snapshot of uploads up to a cutoff and
-- reads only the uploads after it from this index: a few thousand recent rows
-- fleet-wide, at the hot end of the index.
--
-- `volume_commit_uploads` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_commit_uploads_created_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_commit_uploads_created_idx
    ON volume_commit_uploads (created_at) INCLUDE (volume_id, uploaded_bytes);
