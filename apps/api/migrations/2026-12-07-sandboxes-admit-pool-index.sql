-- The create admission's in-lock scan (sandbox_spawn_check_pool, drizzle 0239):
-- under the org's advisory lock it counts and sums the org's live, non-stopped,
-- non-pool sandboxes. Its predicate reads `(metadata->>'pool')`, so without an
-- index that answers it the scan fetches every such row from the heap and
-- detoasts its metadata, once per create, while every other create of the org
-- waits on the lock.
--
-- Prod 2026-12-07, a 100-wide create burst in one org at 00:24 UTC (the night,
-- with the database idle): [create-timing] reserve p50 1070 ms / p95 1688 ms /
-- max 4296 ms of a 1473 ms p50 total. reserve is the admission and the host
-- reservation run side by side; the admission is the one that serializes per
-- org. By day, with the database disk-bound, the same burst's creates took
-- 12 s p50.
--
-- Covering and partial with the function's own predicate, written the same
-- way, so the planner proves it: the scan becomes an index-only range on the
-- org that reads state, cpu, ram_mb and disk_gb from the index and never
-- touches metadata.
--
-- sandboxes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction after db:migrate, after
-- dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_admit_pool_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_admit_pool_idx
    ON sandboxes (org_id) INCLUDE (state, cpu, ram_mb, disk_gb)
 WHERE deleted_at IS NULL
   AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
   AND (metadata->>'pool') IS DISTINCT FROM 'true';
