-- Usage reads answer from an index, not from millions of heap pages.
--
-- Every org usage reader (billing.ts getOrgUsage / getOrgUsageSeries,
-- api/inference.ts inferenceUsage) sums billing_events for one org over a
-- window through usageSource.ts usageWindow. On bill_org_ts_idx (org_id, ts)
-- that is one random heap fetch per row: the org's whole window, every event
-- type, even when the reader wants one type.
--
-- PROD 2026-10-22: the Kortix org writes ~110k rows/day (94% sandbox.uptime/
-- storage). GET /v1/billing/usage over 30 days crossed the 30 s statement_timeout
-- (curl gave up at 30 s); GET /v1/inference/usage?hours=720 took 23.5 s for one
-- org and 503'd for another (57014), to return a few hundred inference rows.
--
-- 1. billing_events_inference_org_ts_idx — PARTIAL on event_type =
--    'inference.tokens', covering every column the inference reader sums. The
--    pushed-down event_type qual matches the predicate, so the read is an
--    index-only scan of that org's inference rows alone. Seeded repro (3.1M
--    rows for the org, 30 d): 74,659 buffers / 474 ms -> 140 buffers / 8 ms.
-- 2. billing_events_org_ts_cover_idx — (org_id, ts) INCLUDE the columns the org
--    roll-ups sum (event_type, size_class, quantity, unit_price_micros), so the
--    30-day roll-up is an index-only scan with no heap fetches instead of a
--    bitmap heap scan over the org's whole window.
--
-- bill_org_ts_idx stays: it is drizzle-managed (schema.ts), and dropping it
-- needs its own reviewed change. billing_events is a HOT table
-- (src/db/lint-migrations.ts): CONCURRENTLY is illegal inside the transactional
-- migrator (25001), so this lives in the psql lane, applied outside any
-- transaction. IDEMPOTENT + expand-only; safe to re-run.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an
-- INVALID index that a later `IF NOT EXISTS` silently skips. Before/after
-- deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   DROP INDEX CONCURRENTLY IF EXISTS billing_events_inference_org_ts_idx;  -- then re-run this file
--   DROP INDEX CONCURRENTLY IF EXISTS billing_events_org_ts_cover_idx;      -- then re-run this file

CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_events_inference_org_ts_idx
    ON billing_events (org_id, ts)
    INCLUDE (size_class, storage_tier, quantity, unit_price_micros)
 WHERE event_type = 'inference.tokens';

CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_events_org_ts_cover_idx
    ON billing_events (org_id, ts)
    INCLUDE (event_type, size_class, quantity, unit_price_micros);
