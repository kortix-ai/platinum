-- sandboxes: the archived boxes that opted into auto-delete, by host and the
-- moment their retention started.
--
-- reconciler.ts enforceAutoDelete runs inline on every 10 s reconcile cycle,
-- on the control pool. Its candidate scan is
--   state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0
--   AND COALESCE(stopped_at, created_at) < NOW() - auto_delete_days days
-- and no index held auto_delete_days, so every archived live box was fetched
-- from the heap to test it. PROD 2026-11-03 (read-only): 66,102 archived live
-- sandboxes, 0 of them with auto_delete_days > 0; EXPLAIN ANALYZE of the
-- candidate scan read 30,121 heap blocks (28,559 from disk) in 4,092 ms to
-- return no row, and pg_stat_activity caught it at 2.3-12.5 s on
-- platinum-cp-ctl, the pool reserved for the leader lease, the reconciler
-- and heartbeats.
--
-- The predicate is the sweep's own, so the index holds only the boxes that
-- opted in (none today) and the scan reads its root page. host_id and the
-- retention start are its keys, the sweep's PARTITION BY and ORDER BY.
--
-- `sandboxes` is an existing table (src/db/lint-migrations.ts): CONCURRENTLY,
-- so it lives here, applied by psql outside any transaction, after dropping an
-- INVALID copy an interrupted build would leave. IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('sandboxes_auto_delete_due_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_auto_delete_due_idx
    ON sandboxes (host_id, (COALESCE(stopped_at, created_at)))
 WHERE state = 'archived' AND deleted_at IS NULL AND auto_delete_days > 0;
