-- Child lookup index for the sandbox parent/child tree.
--
-- Serves the two queries the feature adds: GET /v1/sandboxes/:id/children and
-- GET /v1/sandboxes?parent_id=<id>, both of which are always org-scoped and
-- always exclude soft-deleted rows.
--
-- PARTIAL on purpose. Only CHILD rows are indexed (parent_id IS NOT NULL), and
-- only live ones — the overwhelming majority of sandboxes are roots, so this
-- stays a small index on a very large table instead of one entry per sandbox.
--
-- Lives here rather than in drizzle/migrations/ because `sandboxes` is a HOT
-- table (see src/db/lint-migrations.ts): a plain CREATE INDEX inside the
-- transactional migrator holds a write-blocking lock for the whole build, and
-- CONCURRENTLY is illegal inside a transaction (25001). This dir is applied by
-- psql outside any transaction. IDEMPOTENT + expand-only; safe to re-run.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later `IF NOT EXISTS` silently skips. Before/after
-- deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   -- if sandboxes_parent_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_parent_idx;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_parent_idx
    ON sandboxes (org_id, parent_id)
 WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
