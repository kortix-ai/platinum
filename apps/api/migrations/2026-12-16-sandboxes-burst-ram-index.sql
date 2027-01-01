-- Burst RAM (sandboxes.burst_ram_mb, drizzle 0262): the org pool admission (sandbox_spawn_check_pool) and
-- orgPool.ts orgPoolUsageStatement add each live burst sandbox's guest RAM above the ram_mb it asked for. They
-- read it from this index of the burst rows alone, so the admission's main scan stays the index-only read of
-- sandboxes_admit_pool_idx (2026-12-07) and an org without a burst sandbox reads one empty index range more.
--
-- Covering and partial with the same predicate as the admission, plus burst_ram_mb IS NOT NULL, written the
-- same way, so the planner proves it. NULL on every row but a granted org's lone creates, so it stays small,
-- and a write to any other row never touches it.
--
-- sandboxes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives here, applied by psql outside any
-- transaction after db:migrate, after dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_burst_ram_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_burst_ram_idx
    ON sandboxes (org_id) INCLUDE (ram_mb, burst_ram_mb)
 WHERE burst_ram_mb IS NOT NULL
   AND deleted_at IS NULL
   AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
   AND (metadata->>'pool') IS DISTINCT FROM 'true';
