-- volume_mounts: the rows of a host that show unsaved writes or backpressure.
--
-- Every host's volume save report (vol/hostApi.ts hostVolSave, on each
-- heartbeat) clears the unsaved age and backpressure of the mounts of that
-- host it no longer lists. Its predicate is host_id = $1 AND (unsaved_since IS
-- NOT NULL OR backpressure), with no unmounted_at: a row ended with a stale
-- figure is cleared too. No index served it (volume_mounts_host_idx holds only
-- live rows), so each report read the whole table. Prod 2026-11-25: a seq scan
-- of all ~80k rows (5.4k buffers, ~31 ms) about 1.5 times a second, every one
-- of the table's sequential scans (~110k tuples/s, a quarter of the database's
-- buffer hits), to find 0 or 1 row.
--
-- This index holds only the rows the predicate can accept (one, on prod), so
-- the report reads its host's few flagged rows. The UPDATE's answer is
-- unchanged, with or without this index.
--
-- `volume_mounts` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_unsaved_host_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_unsaved_host_idx
    ON volume_mounts (host_id)
 WHERE unsaved_since IS NOT NULL OR backpressure;
