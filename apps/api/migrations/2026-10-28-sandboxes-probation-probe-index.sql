-- Partial index: the live sandboxes that are host-probation probes.
--
-- probation.evaluateInFlight runs from every reconciler cycle and asked for
-- them with `deleted_at IS NULL AND COALESCE(metadata->>'probationProbe', '')
-- = 'true'`. No index covers that, so it read and de-TOASTed the metadata of
-- every live sandbox. Prod 2026-10-28 (read-only): EXPLAIN ANALYZE did not
-- finish inside the 30 s statement_timeout, and a 60 s pg_stat_activity sample
-- found it active in 155 of 300 polls. So the probation pass failed every cycle
-- (no probation host was ever verified) while holding a pool connection and
-- the instance's disk.
--
-- The query now states this predicate (PROBATION_PROBE_SQL in probation.ts),
-- which COALESCE(x, '') = 'true' already meant: x = 'true'. The index holds
-- only probes (none, or a handful while a host is on probation), keyed on
-- host_id so the per-host "already being probed" check uses it too.
--
-- THE PREDICATE MUST STAY BYTE-IDENTICAL to PROBATION_PROBE_SQL, or the planner
-- cannot prove the query implies it and falls back to the heap scan
-- (probation.test.ts guards this).
--
-- `sandboxes` is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY, so it
-- lives here, applied by psql outside any transaction. IDEMPOTENT +
-- expand-only. Recovery from an interrupted build: see
-- 2026-10-15-sandboxes-direct-tcp-index.sql.

CREATE INDEX CONCURRENTLY IF NOT EXISTS sandboxes_probation_probe_idx
    ON sandboxes (host_id)
 WHERE deleted_at IS NULL
   AND (metadata ->> 'probationProbe') = 'true';
