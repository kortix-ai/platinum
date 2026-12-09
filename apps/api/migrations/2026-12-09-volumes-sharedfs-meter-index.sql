-- The shared-volume meter's page read (vol/sharedfsMeter.ts meterSharedfs, run
-- by the volume sweep): this region's live shared volumes, in id order,
--   WHERE fs_type = 'sharedfs' AND driver = 'vold' AND deleted_at IS NULL
--     AND id > $after [AND region IS NOT DISTINCT FROM $region]
--   ORDER BY id LIMIT 1000.
--
-- Prod 2026-12-09 ~21:20 UTC, EXPLAIN (ANALYZE, BUFFERS) of the first page:
-- 134 ms, 5,699 buffers (597 from disk). The planner bitmap-scans every live
-- vold volume, filters all but the shared ones out (31,867 rows removed for
-- 1,143 kept) and sorts them; every page repeats it, so each pass reads the
-- table's live volumes again. `volumes` showed 5 such reads and 370,350 rows
-- read a minute, 6.6% of the database's disk reads.
--
-- Partial on the read's own predicate, keyed on its order, so a page is an
-- index range over shared volumes only.
--
-- volumes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by infra/scripts/apply-hand-migrations.sh outside any
-- transaction, after dropping an INVALID copy an interrupted build would
-- leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volumes_sharedfs_live_id_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volumes_sharedfs_live_id_idx
    ON volumes (id)
 WHERE fs_type = 'sharedfs'
   AND driver = 'vold'
   AND deleted_at IS NULL;
