-- billing_events: an org's events of one type in (ts, id) order, for the
-- type-filtered GET /v1/billing/events feed (billingEvents.ts).
--
-- The feed reads WHERE org_id = $ AND event_type = $ ORDER BY ts, id. With only
-- bill_org_ts_idx (org_id, ts) a type the org has few of is found by walking
-- the org's every event in ts order and fetching each from the heap. Prod
-- 2026-11-04 (read-only, org …9SXKPT, 1.6 M events, 1.39 M of them
-- sandbox.uptime): the first page of sandbox.egress took 11.2 s,
-- template.build 12.2 s, sandbox.requests 28.9 s and sandbox.snapshot 44.6 s
-- (past the 30 s statement timeout: a 503). The org polled the feed 79 times
-- in 6 h (p50 5.0 s, p90 14 s, 523 s of database time), and those scans
-- stalled unrelated reads on IO/DataFileRead.
--
-- Partial: sandbox.uptime (3.02 M of 5.32 M rows) and inference.tokens
-- (1.61 M, its own billing_events_inference_org_ts_idx) are left out, so the
-- index holds ~0.68 M rows and neither of the two busiest meters writes to it.
-- The feed states the same predicate as a literal (the planner uses a partial
-- index only when the query implies its predicate, also for a generic plan).
--
-- `billing_events` is an existing table (src/db/lint-migrations.ts):
-- CONCURRENTLY, so it lives here, applied by psql outside any transaction,
-- after dropping an INVALID copy an interrupted build would leave.
-- IDEMPOTENT + expand-only.

SELECT format('DROP INDEX CONCURRENTLY IF EXISTS %s', i.indexrelid::regclass)
  FROM pg_index i
 WHERE i.indexrelid = to_regclass('billing_events_org_type_ts_idx')
   AND NOT i.indisvalid
\gexec
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_events_org_type_ts_idx
    ON billing_events (org_id, event_type, ts, id)
 WHERE event_type NOT IN ('sandbox.uptime', 'inference.tokens');
