-- Tier-eligibility cash index.
--
-- PRODUCT DECISION: automatic tier qualification deliberately does NOT consider
-- historical spend. Existing orgs stay on their current/default/manual limits and
-- enter the automatic ladder only after a NEW post-rollout qualifying event
-- (see billing.tier_eligibility_started_at + the evaluator's cutoff filter). So
-- there is intentionally NO backfill of credit_ledger.cash_delta_cents here — in
-- particular we never infer cash from wallet credit (a $50 charge can grant $60 of
-- credit; treating the $60 as $60 cash would be financially wrong). Going forward
-- the credit primitive writes the real Stripe cash on each cash-moving row.
--
-- This migration adds ONLY the partial index the evaluator's per-org cash sums use.
-- IDEMPOTENT + expand-only. NOT run by `bun run db:migrate` (that runner owns
-- drizzle/migrations/*); this dir is applied by psql outside a transaction as part
-- of the standard deploy. Safe to re-run.
--
-- CONCURRENTLY because credit_ledger is a hot table: a plain CREATE INDEX holds a
-- write-blocking lock for the whole build. CONCURRENTLY needs to run outside a
-- transaction, which is exactly how this dir is applied (psql autocommit).
--
-- OPERATIONAL NOTE: an interrupted CREATE INDEX CONCURRENTLY can leave an INVALID
-- index that a later `IF NOT EXISTS` will skip (so the index silently never builds).
-- Before/after deploy, check and recover:
--   SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;
--   -- if credit_ledger_cash_org_idx is listed:
--   DROP INDEX CONCURRENTLY IF EXISTS credit_ledger_cash_org_idx;
--   -- then re-run this file.

CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_cash_org_idx
    ON credit_ledger (org_id, created_at)
 WHERE cash_delta_cents IS NOT NULL;
