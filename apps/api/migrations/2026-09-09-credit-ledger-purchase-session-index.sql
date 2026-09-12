-- Legacy checkout grants used event-id keys, so a second Stripe Event for the
-- same checkout must probe the stored checkout session as well as the new
-- business key. This partial expression index keeps that compatibility lookup
-- off the global hot credit_ledger scan. CONCURRENTLY is required here because
-- the ledger is written continuously in live environments. This is a read-path
-- performance prerequisite, not a uniqueness guard: its absence must never
-- turn a correctly idempotent money event into a 503.
--
-- This directory is applied after drizzle with psql autocommit. Missing only
-- this non-unique lookup index preserves correctness but may sequential-scan;
-- the separate hand-applied uniqueness prerequisites remain independently
-- gated. billingLedgerGuards reports this index as repair owed.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY leaves an INVALID
-- index that later IF NOT EXISTS silently skips. Before re-running, check:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
-- If credit_ledger_purchase_checkout_session_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS credit_ledger_purchase_checkout_session_idx;
-- then re-run this file.
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_purchase_checkout_session_idx
  ON credit_ledger ((metadata->>'checkout_session'))
  WHERE type = 'purchase';
