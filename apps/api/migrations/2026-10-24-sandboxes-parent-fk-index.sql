-- The parent_id self-FK uses ON DELETE SET NULL for every child, including
-- soft-deleted children and rows outside the deleted parent's organization.
-- The (org_id, parent_id) live-child inventory index cannot serve that probe.
-- Omit only NULL parents; do not add org/deleted_at/state/runtime predicates.
-- This supports both the 30/90-day purge and failed-start hard-delete paths
-- without changing either retention policy or the deletion audit triggers.
--
-- Run against the direct endpoint, outside the transactional Drizzle lane.
-- An interrupted build can leave an INVALID index that IF NOT EXISTS skips:
-- inspect pg_index.indisvalid, DROP INDEX CONCURRENTLY only the invalid index,
-- then re-run this file. Never drop a valid serving index as routine deployment.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_parent_fk_idx
    ON sandboxes (parent_id)
 WHERE parent_id IS NOT NULL;
