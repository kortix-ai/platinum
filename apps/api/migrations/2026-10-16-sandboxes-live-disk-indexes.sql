-- Partial indexes: the sandboxes whose rootfs occupies host disk right now.
--
-- Seven queries sum or test "live" sandboxes with the same predicate,
--   deleted_at IS NULL AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
-- per HOST (scheduler.ts diskOverProvisionGate and reconcileHostCapacity,
-- reconciler.ts) or per ORG (api/sandboxes.ts poolViolation, diskGrow.ts). The
-- host/state and org/state indexes cannot serve `state NOT IN`, so every one of
-- them heap-fetches EVERY non-deleted row of its host or org, ~85% of them
-- archived, and filters them out afterwards.
--
-- The worst of them sits on the create hot path. diskOverProvisionGate is
-- evaluated once per candidate host inside the placement statement, which holds
-- the chosen host's row lock (FOR UPDATE) and runs inside the create
-- transaction. Prod 2026-10-15, 24 h: sandbox.create pickup (host_commands
-- picked_at - created_at) p50 1.45 s / p90 12.41 s / p99 26.35 s against 0.05 s
-- for stop and start on the same hosts; all of it before COMMIT (post-commit
-- pickup p90 0.01 s). One host's gate subquery: 12,424 heap blocks, 16,055 rows
-- removed by the filter, to sum 40 rows, 1.4 s. Caught live: one placement
-- statement on disk reads for 8.8 s while a second create waited on its host
-- row lock and two more on the org lock behind that. poolViolation for the
-- largest org: 25,731 heap blocks to sum 171 rows.
--
-- Each index holds only the disk-occupying rows (~50 per host fleet-wide today),
-- so these become probes of a few dozen entries.
--
-- THE PREDICATE MUST STAY IDENTICAL (same states, same order) to the queries'
-- `state NOT IN (...)`, written as a literal, or the planner cannot prove the
-- query implies it and falls back to the heap scan (liveDiskIndex.int.test.ts
-- and hostHealthGate.test.ts guard this).
--
-- Lives here rather than in drizzle/migrations/ because `sandboxes` is a HOT
-- table (see src/db/lint-migrations.ts): CONCURRENTLY is illegal inside the
-- transactional migrator (25001). This dir is applied by psql outside any
-- transaction. IDEMPOTENT + expand-only; safe to re-run.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later `IF NOT EXISTS` silently skips. Before/after
-- deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_live_disk_host_idx;  -- then re-run this file
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_live_disk_org_idx;

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_disk_host_idx
    ON sandboxes (host_id)
 WHERE deleted_at IS NULL
   AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted');

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_disk_org_idx
    ON sandboxes (org_id)
 WHERE deleted_at IS NULL
   AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted');
