-- Partial index: the live sandboxes that carry at least one DIRECT tcp exposure.
--
-- Every host's edge polls POST /internal/hosts/self/tcp-bindings every few
-- seconds, and directTcpRows (src/directTcp.ts) answered it by reading every
-- non-deleted sandbox on that host: ~16k heap rows, ~13k pages, of which the
-- archived ~85% are filtered only after the heap fetch (the host/state index
-- cannot serve `state NOT IN`). Then it unpacked each row's exposures jsonb.
--
-- Prod 2026-10-15: 1.2 polls/s, p50 1.0 s, p90 10 s, max 20 s, 23% of ALL
-- control-plane request time (mean 3.2 s, ~3.8 of the 24 pool connections held
-- at any moment), the disk reads stalling every other query behind it (admin
-- overview.json p50 2-7 s, capacity.json p50 8 s). And the fleet had ZERO
-- sandboxes with a direct tcp exposure: all of it found nothing.
--
-- With this index and the identical predicate in directTcpRows, the planner
-- reads only sandboxes that have a direct tcp exposure: an empty index today,
-- a handful of rows when the feature is used.
--
-- THE PREDICATE MUST STAY BYTE-IDENTICAL to DIRECT_TCP_JSONPATH in
-- src/directTcp.ts, or the planner cannot prove the query implies it and falls
-- back to the heap scan (directTcp.test.ts guards this).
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
--   -- if sandboxes_direct_tcp_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS sandboxes_direct_tcp_idx;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_direct_tcp_idx
    ON sandboxes (host_id)
 WHERE deleted_at IS NULL
   AND (metadata -> 'exposures') @? '$.* ? (@.direct == true && @.protocol == "tcp")';
