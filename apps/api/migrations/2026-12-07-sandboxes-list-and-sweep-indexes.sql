-- The sandbox list and three background sweeps read only the sandboxes rows
-- they need, never every live row's heap and TOASTed metadata.
--
-- Prod 2026-12-07 13:50-14:00 UTC: 1.1 GB of disk reads a minute, 55% of it
-- sandboxes (heap 48k + TOAST 26k blocks/min; 462 MB heap, 6.3 GB TOAST, ~80k
-- live of ~284k rows). Each statement below filtered on metadata (or a column
-- no index held), so it fetched every live row and detoasted its metadata:
--
-- 1. sandboxes_org_list_visible_idx: GET /v1/sandboxes (sandboxInventoryPage.ts
--    sandboxPage, its listTotal, and the route's count). The list hides pool
--    VMs with (metadata->>'pool') IS DISTINCT FROM 'true', so the id walk and
--    the paginated total detoasted every walked row: one org with 18,330 live
--    sandboxes paged its list at offset=100 14.3 s, offset=300 48.9 s, then 503
--    at 60-77 s. With the predicate in the index, the walk and the count are
--    index-only scans. state and runtime ride along so the dashboard's two
--    filters are evaluated from the index too (both columns are already
--    indexed, so no update loses HOT for them).
--
-- 2. sandboxes_live_api_runner_idx: the runner guard's pass over live API runner
--    VMs (runners/apiAbuse.ts apiGuardPass, 29 s), its suspended-org stop
--    (runners/abuseResponse.ts stopSuspendedOrgs, 27 s) and an org's runner
--    count at create (runners/apiRunners.ts regionRunnerCounts). Every 30 s.
--    The statements state this predicate with SQL literals: a parameter
--    (metadata->>$1 = $2) can never match a partial index.
--
-- 3. sandboxes_live_budget_idx: the spend-cap reap (sandboxBudget.ts
--    reapSandboxBudgets, 25 s, every 30 s). ORDER BY id LIMIT walked
--    sandboxes_live_state_idx over every live row to find the handful with a cap
--    (pg_stats: max_cost_micros null_frac 0.9999).
--
-- metadata is already referenced by other sandboxes indexes, so a metadata
-- update was never HOT; these add no lost HOT updates. max_cost_micros changes
-- only on a PATCH of the cap.
--
-- sandboxes exists (src/db/lint-migrations.ts): CONCURRENTLY, so this lives
-- here, applied by psql outside any transaction after db:migrate, after
-- dropping an INVALID copy an interrupted build would leave. IDEMPOTENT +
-- expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_org_list_visible_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_org_list_visible_idx
    ON sandboxes (org_id, created_at DESC, id DESC) INCLUDE (state, runtime)
 WHERE deleted_at IS NULL AND (metadata->>'pool') IS DISTINCT FROM 'true';

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_live_api_runner_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_api_runner_idx
    ON sandboxes (org_id)
 WHERE deleted_at IS NULL AND state NOT IN ('deleted', 'failed-start') AND (metadata->>'runner') = 'api';

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_live_budget_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_live_budget_idx
    ON sandboxes (id)
 WHERE deleted_at IS NULL AND max_cost_micros IS NOT NULL;
