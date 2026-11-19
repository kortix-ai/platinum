-- volume_mounts: a volume's live mounts, and its live root or exclusive ones.
--
-- Every create checks each volume it mounts (rootVolume.ts assertSingleWriter):
-- is there a live root mount or a live exclusive one, and more than one live
-- mount? The read fetched every live mount row through
-- volume_mounts_volume_state_idx, which also walks the volume's unmounted
-- history. Prod 2026-11-04: a shared Kortix drive had 17,157 rows, 1,245 of
-- them live; one check was 15.5 ms and 782 buffers, in every create that
-- mounts it.
--
-- The root/exclusive index is tiny (one row per root or exclusive mount); the
-- live index answers "more than one" after two entries.
--
-- `volume_mounts` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping INVALID copies an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid IN (to_regclass('volume_mounts_live_sole_idx'), to_regclass('volume_mounts_live_volume_idx'))
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_live_sole_idx
    ON volume_mounts (volume_id) INCLUDE (mount_path, exclusive)
 WHERE unmounted_at IS NULL AND (mount_path = '/' OR exclusive);
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_live_volume_idx
    ON volume_mounts (volume_id)
 WHERE unmounted_at IS NULL;
