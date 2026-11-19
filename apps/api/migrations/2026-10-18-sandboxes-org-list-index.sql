-- One org's sandbox list reads that org's rows, not every live sandbox.
--
-- GET /v1/sandboxes is `WHERE org_id = $1 AND deleted_at IS NULL ORDER BY
-- created_at DESC, id DESC LIMIT n`. With no (org_id, created_at) index the
-- planner walks sandboxes_created_idx, the GLOBAL live set in created_at order,
-- and filters by org afterwards. For an org whose newest sandboxes are not the
-- fleet's newest, that is nearly the whole live set.
--
-- PROD 2026-10-18: org_01KVE0DC (53 live rows) listed by scanning 72,869 rows
-- removed by the filter, 72,714 buffers, 496 ms on a quiet database. Under load
-- the same statement crossed the 30 s statement_timeout: 37 list 503s (SQLSTATE
-- 57014) in 8 h from two orgs, 14 of them in one hour after the audit flood was
-- already fixed. The `?paginated=true` count(*) shares the predicate and walks
-- the same way.
--
-- (org_id, created_at DESC, id DESC) matches the ORDER BY exactly, so the list
-- becomes a probe of `limit` entries and the count reads one org's index range.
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
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_org_created_idx;  -- then re-run this file

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_org_created_idx
    ON sandboxes (org_id, created_at DESC, id DESC)
 WHERE deleted_at IS NULL;
