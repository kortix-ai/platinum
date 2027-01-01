-- Finds a sandbox's mounts whether they have ended or not.
--
-- volume_mounts_live_sandbox_path_uq only holds live mounts, so a lookup that
-- must also see ended ones read the whole table: the billing flush's root
-- volume check (billingFinalize.ts) and the volume boot figures on the status
-- page (status.ts). Ended rows are kept for 30 days, so that is most of it.
--
-- CONCURRENTLY, so writers are not blocked; this directory is applied by psql
-- outside any transaction. Idempotent and expand-only. An interrupted build
-- leaves an INVALID index that IF NOT EXISTS would skip, so one is dropped first.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('volume_mounts_sandbox_path_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS volume_mounts_sandbox_path_idx
    ON volume_mounts (sandbox_id, mount_path);
