-- volume_mounts: the live rows of a host that show dirty bytes.
--
-- Every complete volume save report (vol/hostApi.ts hostVolSave, on each
-- heartbeat of each host) zeroes the dirty bytes of the live mounts of that
-- host it no longer lists (clearUnlistedDirtySql):
--   host_id = $1 AND unmounted_at IS NULL AND dirty_bytes > 0
--     AND state <> 'unflushed' AND id NOT IN (<the listed mounts>)
-- volume_mounts_host_idx found the host's live rows and every one of them was
-- read from the heap for dirty_bytes. Prod EU 2026-12-10 ~14:55 UTC, read-only
-- EXPLAIN ANALYZE for one host: 3,070 rows, 1,710 buffers, to find 1 of the
-- fleet's 2 dirty live rows (of 8,713). On a cold cache each run sat 1-3 s in
-- IO/AioIoCompletion: 39 of 94 one-second pg_stat_activity samples at ~14:47.
-- The unsaved-age half of the same report has had its own index since
-- 2026-11-25 (volume_mounts_unsaved_host_idx); this is the other half.
--
-- This index holds only the rows the predicate can accept, so the report reads
-- its host's few dirty rows. The UPDATE's answer is unchanged. A row's update
-- that moves dirty_bytes is no longer HOT; only the few mounts with writes in
-- flight move it, and an unchanged figure is never written (hostVolSave).
--
-- `volume_mounts` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_dirty_host_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_dirty_host_idx
    ON volume_mounts (host_id)
 WHERE unmounted_at IS NULL
   AND dirty_bytes > 0;
