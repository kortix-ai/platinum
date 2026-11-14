-- The minute reapers find their few candidates without reading every volume.
--
-- volumes rows are never removed (a delete sets deleted_at), so a scan of the
-- table grows with every volume an org has ever made, at ~1,000 a day for a
-- busy org. Two reaper steps (vol/gc.ts runReapers, every 60 s on the region
-- leader) read it whole on every pass:
--
-- 1. volumes_vold_temp_live_idx: reapTemporaryVolumes, the live temporary
--    volumes whose owner stopped heartbeating. Temporary volumes are few at
--    any moment; the scan read all of them and every other volume too.
--
-- 2. volumes_vold_owned_live_idx: rootVolume.ts reapRootVolumes, the live
--    volumes a sandbox owns (root volumes, delete_with_sandbox forks) whose
--    sandbox is gone. Its predicate repeats the query's, and the query reads
--    in its order (ORDER BY attached_to): the planner overestimates the live
--    root volumes tenfold (most root volumes are deleted ones) and, unordered,
--    kept the sequential scan. The walk is then the live owned volumes.
--
-- Throwaway database, 104k live of 331k volumes (6.7k live owned, 20
-- temporary), warm: 1. 5,050 buffers / 16 ms (every live volume, through
-- volumes_vold_org_live_idx; a Parallel Seq Scan with no history) to 2 / 0.06 ms;
-- 2. a Seq Scan of all 331k rows, 14,000 buffers of volumes, to 1,460.
--
-- volumes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction, after dropping an INVALID
-- copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volumes_vold_temp_live_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volumes_vold_temp_live_idx
    ON volumes (created_at)
 WHERE driver = 'vold' AND temporary AND deleted_at IS NULL;

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volumes_vold_owned_live_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volumes_vold_owned_live_idx
    ON volumes (attached_to)
 WHERE driver = 'vold' AND deleted_at IS NULL AND (mount_path = '/' OR delete_with_sandbox);
