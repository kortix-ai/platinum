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
-- billing_events_inference_org_ts_idx — PARTIAL on event_type =
-- 'inference.tokens', covering every column the inference reader sums. The
-- pushed-down event_type qual matches the predicate, so the read is an
-- index-only scan of that org's inference rows alone. Seeded repro (3.1M rows
-- for the org, 30 d): 74,659 buffers / 474 ms -> 140 buffers / 8 ms.
--
-- A second, full covering index on (org_id, ts) was REMOVED (2026-10-22): its
-- CONCURRENTLY build on prod's billing_events hit the statement timeout and
-- failed the prod deploy, leaving an INVALID index that costs a write on every
-- insert to this table and serves no read. It bought 2.4 s -> 2.0 s on the
-- 30-day org roll-up — not worth a full-table index on the hottest table. The
-- roll-up's real fix is the compact-segment read path (billingCutover.ts).
-- The DROP below removes it wherever it exists, valid or not.
--
-- billing_events is a HOT table (src/db/lint-migrations.ts): CONCURRENTLY is
-- illegal inside the transactional migrator (25001), so this lives in the psql
-- lane, applied outside any transaction. IDEMPOTENT; safe to re-run.
--
-- An index build on this table can take longer than the role's default
-- statement_timeout; lock waits stay bounded by the deploy's lock_timeout.
SET statement_timeout = 0;

DROP INDEX CONCURRENTLY IF EXISTS billing_events_org_ts_cover_idx;

-- OPERATIONAL NOTE: an interrupted build leaves an INVALID index that
-- IF NOT EXISTS then skips. Check: SELECT indexrelid::regclass FROM pg_index
-- WHERE NOT indisvalid; recover with DROP INDEX CONCURRENTLY IF EXISTS
-- billing_events_inference_org_ts_idx; and re-run this file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS billing_events_inference_org_ts_idx
    ON billing_events (org_id, ts)
    INCLUDE (size_class, storage_tier, quantity, unit_price_micros)
 WHERE event_type = 'inference.tokens';
