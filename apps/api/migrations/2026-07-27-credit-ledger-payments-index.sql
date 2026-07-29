-- Admin payments-list scan index.
--
-- The admin payments screen lists every INBOUND charge fleet-wide, newest first:
-- credit_ledger rows of type 'purchase' or 'topup'. Those two are a thin slice of
-- a table dominated by per-cycle 'usage' debits (one row per sandbox per sampler
-- cycle), so without a partial index the panel's first page is a sequential scan
-- over every debit this cluster has ever billed, and it degrades linearly with
-- metered usage rather than with revenue.
--
-- Partial on the two cash-in types and ordered to match the query's ORDER BY
-- created_at DESC, so the LIMIT/OFFSET page reads straight off the index.
--
-- IDEMPOTENT + expand-only. NOT run by `bun run db:migrate` (that runner owns
-- drizzle/migrations/*); this dir is applied by psql outside a transaction as part
-- of the standard deploy. Safe to re-run.
--
-- CONCURRENTLY because credit_ledger is a hot table: a plain CREATE INDEX holds a
-- write-blocking lock for the whole build, which would stall every purchase,
-- top-up, refund and sampler debit for its duration. CONCURRENTLY must run outside
-- a transaction, which is exactly how this dir is applied (psql autocommit).
--
-- ORDERING: this is a pure read optimisation. The payments endpoints are correct
-- without it, so it may be applied before or after the deploy — unlike the
-- credit_ledger unique keys, whose ordering is a correctness requirement.
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an INVALID
-- index that a later `IF NOT EXISTS` will skip (so the index silently never builds).
-- Before/after deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   -- if credit_ledger_payments_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS credit_ledger_payments_idx;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_payments_idx
    ON credit_ledger (created_at DESC)
 WHERE type IN ('purchase', 'topup');
