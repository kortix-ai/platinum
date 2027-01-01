-- Every cell in any state, by Worker: the admin Workers view
-- (cellStates.ts listWorkers) reads exactly this set on each poll. Without it
-- that read is a scan of the whole sandboxes table every 15 s while the page is
-- open. Partial, so it holds only the cell rows that are not deleted: none on
-- prod today, about a thousand on dev.
--
-- Hot table: build outside the transactional Drizzle lane (UPGRADE.md).
-- If an interrupted build leaves this index INVALID, IF NOT EXISTS skips it:
-- check pg_index.indisvalid, DROP INDEX CONCURRENTLY the invalid index, then
-- re-run this file. Never drop a valid serving index as a routine deploy step.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_cells_idx
    ON sandboxes (org_id, worker)
 WHERE runtime = 'cell' AND deleted_at IS NULL;
