-- Public Workers cellCounts/cellsOf read every undeleted Worker association,
-- regardless of runtime. The API validates runtime/worker at create, but the DB
-- does not enforce that invariant; adding runtime='cell' would change results.
-- sandboxes_cells_idx serves the admin runtime-cell inventory and stays intact.
--
-- Sparse (no deleted or unassociated rows), no INCLUDE/state payload: storage
-- scales with live associations, not sandbox history, and state-only changes do
-- not introduce a new indexed column. Inserts/deletes/reassociation still pay
-- the additional B-tree maintenance cost. See UPGRADE.md for measured scope.
--
-- Run against the direct endpoint, outside the transactional Drizzle lane.
-- An interrupted build can leave an INVALID index that IF NOT EXISTS skips:
-- inspect pg_index.indisvalid, DROP INDEX CONCURRENTLY only the invalid index,
-- then re-run this file. Never drop a valid serving index as routine deployment.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_worker_associations_idx
    ON sandboxes (org_id, worker)
 WHERE deleted_at IS NULL AND worker IS NOT NULL;
