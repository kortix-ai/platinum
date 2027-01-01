-- sandboxes: deleted rows by id, with when they were deleted.
--
-- vol/gc.ts reapDeletedSandboxMounts runs every minute (runReapers): it ends
-- the live mount rows (~6,100 on prod) of sandboxes deleted more than ten
-- minutes ago. Its plan walks every live mount and looks its sandbox up by
-- primary key, then reads the heap row only to test deleted_at; with
-- sandboxes at 359 MB and a 335 MB buffer cache those reads are mostly cold.
-- Prod 2026-11-03: the UPDATE was reported 11 times in 6 h still running on a
-- request-pool connection after 5 s (up to 11.4 s, IO/DataFileRead), with
-- the statements queued behind it waiting too (the 15:47 and 15:59 stalls).
--
-- With the deleted rows' ids and deleted_at in one partial index, each probe
-- is an index-only lookup: a live sandbox is not in it at all, a deleted one
-- answers deleted_at from the index. deleted_at is already in
-- sandboxes_created_idx's predicate, so HOT-eligible updates stay HOT.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_deleted_id_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_deleted_id_idx
    ON sandboxes (id) INCLUDE (deleted_at)
 WHERE deleted_at IS NOT NULL;
