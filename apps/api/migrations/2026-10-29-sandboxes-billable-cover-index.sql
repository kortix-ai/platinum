-- The billing sampler's candidate walk (billing.ts sampleUptime) as an
-- index-only scan over billable sandboxes, in id order.
--
-- Each batch asks for the next 1,000 non-deleted, non-pool sandboxes after the
-- cursor whose state can bill (running/stopping, plus stopped/archived with
-- flags.bill_storage on, which billing.mode projects on), ORDER BY id. No index
-- held only those rows, so the walk went through sandboxes_pkey and filtered
-- state, deleted_at and metadata on the heap: every one of 160k rows on prod
-- 2026-10-28, 60% of them deleted tombstones, each cycle. '[billing] sample err:
-- canceling statement due to statement timeout' appeared 17 times in 2.5 h.
--
-- The predicate is the query's own, written the same way so the planner can
-- prove the query implies it. INCLUDE carries every sandboxes column the
-- statement reads, so the walk never touches the heap. ~64k rows, about 5 MB.
-- (With bill_storage off the candidates are running/stopping only, a subset of
-- the live-disk indexes' rows, and those already serve it.)
--
-- sandboxes is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY, so it
-- lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_billable_cover_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_billable_cover_idx
    ON sandboxes (id)
       INCLUDE (org_id, created_by, cpu, ram_mb, disk_gb, state, started_at, created_at, billable_since)
 WHERE deleted_at IS NULL
   AND state IN ('running', 'stopping', 'stopped', 'archived')
   AND (metadata->>'pool')::text IS DISTINCT FROM 'true';
