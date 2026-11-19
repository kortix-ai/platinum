-- Compact exact-count path for GET /v1/sandboxes?paginated=true.
--
-- The ordered page index also contains created_at and id, so repeated org IDs
-- cannot deduplicate. Counting a large org can therefore scan the whole heap
-- even though returning its first 50 rows is cheap. This count-only key lets
-- PostgreSQL compress repeated org IDs into posting lists.
--
-- Isolated PostgreSQL 16, 80,000 undeleted rows in one org, fixed 100 count
-- requests/s, ABBA: client count p95 16.75 -> 4.88 ms; 2,502 -> 72 buffers.
-- All 2,000 counts and 200 concurrent quiet-org pages were checked. This is SQL
-- evidence, not a production/fleet qualification. Index size was 576 KiB.
--
-- No state predicate: stopped, archived and failed rows still belong in exact
-- totals until deleted_at is set. No approximation, query hint or API change.
-- Adds one B-tree to maintain on inserts/deletes; existing indexes stay intact.
--
-- Hot table: build outside the transactional Drizzle lane (UPGRADE.md).
-- If an interrupted build leaves this index INVALID, IF NOT EXISTS skips it:
-- check pg_index.indisvalid, DROP INDEX CONCURRENTLY the invalid index, then
-- re-run this file. Never drop a valid serving index as a routine deploy step.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_org_live_count_idx
    ON sandboxes (org_id)
 WHERE deleted_at IS NULL;
