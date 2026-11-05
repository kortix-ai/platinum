-- sandboxes: the archives that still pin a guest-RAM image, oldest first, for
-- the archive memory drop (archiveMemoryDrop.ts listArchiveMemoryDropCandidates).
--
-- The pass reads at most storage.archive_drop_memory_per_pass rows (default
-- 50) every 10 minutes, oldest archive first. Without an index that is a scan
-- of every archived row (prod 2026-11-05: 66.4 k archived, non-deleted, of
-- ~250 k sandboxes) per page; with it, a range of this index the length of the
-- page. The predicate is exactly the candidate set, and the drop itself takes a
-- row out of it (snap_refs_mem_key goes NULL), so the index shrinks as the
-- backlog drains. The expression is the one the query orders by, written the
-- same way: GREATEST(archived_at, stopped_at), the age of the archive.
--
-- Its columns change only when a box is archived, unarchived or dropped, so
-- it costs the sandboxes write path nothing on its hot updates.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping
-- an INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_archived_mem_drop_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_archived_mem_drop_idx
    ON sandboxes ((GREATEST(archived_at, stopped_at)))
 WHERE state = 'archived'
   AND deleted_at IS NULL
   AND snap_refs_mem_key IS NOT NULL;

-- The undo (restoreDroppedArchiveMemory): the rows a drop changed, newest
-- first. Empty until a drop runs; only the drop and the undo write its column.
SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_mem_dropped_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_mem_dropped_idx
    ON sandboxes (snap_refs_mem_dropped_at)
 WHERE snap_refs_mem_dropped_key IS NOT NULL;
