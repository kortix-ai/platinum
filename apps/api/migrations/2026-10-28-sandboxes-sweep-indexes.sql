-- Partial indexes for three control-plane scans that read the whole `sandboxes`
-- table to find a handful of rows. Same class, and same fix, as
-- 2026-10-15-sandboxes-direct-tcp-index.sql.
--
-- Prod 2026-10-28 (read-only): `sandboxes` 155,815 rows (74,866 deleted),
-- pg_stat_user_tables seq_scan 38.5M, seq_tup_read 847 billion. A 60 s
-- pg_stat_activity sample put the tcp-ingress listener refresh in 479 of 300
-- polls (more than one copy active on average).
--
-- 1. sandboxes_tcp_exposure_idx — tcpIngress.listBindingsFromDb, every 10 s and
--    on every expose/unexpose. EXPLAIN ANALYZE on prod: Parallel Seq Scan over
--    the whole table, 17,922 buffers read from disk, 4,517 ms, to return the
--    2 rows of the ONE sandbox in the fleet with a tcp exposure. The query now
--    states this predicate verbatim (TCP_EXPOSURE_JSONPATH, tcpIngress.ts), so
--    it reads only sandboxes that have a tcp exposure.
-- 2. sandboxes_drifted_tombstone_idx — the reconciler's drifted-tombstone pass
--    (`deleted_at IS NOT NULL AND state <> 'deleted'`), every cycle. Prod plan:
--    Parallel Seq Scan for 0 matching rows.
-- 3. sandboxes_deleted_at_idx — closeDeletedWatermarks and the other recent-
--    deletion passes (`deleted_at > now() - interval`). Prod plan: Parallel Seq
--    Scan for the ~2.8k sandboxes deleted in the last 72 h.
--
-- Postgres 16 with prod-shaped rows (155k sandboxes, ~600 B metadata each):
-- tcp ingress 18.3 ms -> 0.06 ms, drifted tombstone 19.3 ms -> 0.008 ms,
-- recent deletions 25-143 ms -> 6.7 ms. Prod's rows are colder and wider, so
-- its before-numbers are larger (4.5 s for the first).
--
-- THE TCP PREDICATE MUST STAY BYTE-IDENTICAL to TCP_EXPOSURE_JSONPATH in
-- src/tcpIngress.ts, or the planner cannot prove the query implies it and falls
-- back to the heap scan (tcpIngress.test.ts guards this).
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
--   -- if one of the three below is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS <name>;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_tcp_exposure_idx
    ON sandboxes (created_at, id)
 WHERE deleted_at IS NULL
   AND (metadata -> 'exposures') @? '$.* ? (@.protocol == "tcp")';

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_drifted_tombstone_idx
    ON sandboxes (id)
 WHERE deleted_at IS NOT NULL
   AND state <> 'deleted';

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_deleted_at_idx
    ON sandboxes (deleted_at DESC)
 WHERE deleted_at IS NOT NULL;
