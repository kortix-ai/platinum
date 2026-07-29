-- credit_ledger index builds, split out of drizzle migration 0024.
--
-- WHY THIS FILE EXISTS
-- credit_ledger is a hot table: one row per balance change, written by the 60s
-- sampler debit, every purchase, every auto top-up, every refund. A plain
-- CREATE INDEX inside the transactional migrator takes a lock that blocks writers
-- for the entire build, and re-adding a foreign key validates the whole table
-- under that same lock. Both are done here instead, CONCURRENTLY, which cannot
-- run inside a transaction and therefore cannot live in drizzle/migrations/.
--
-- ORDERING (this is not optional)
--   1. bun run db:migrate            -- adds the columns + the NOT VALID FK
--   2. psql -f THIS FILE             -- builds the indexes, validates the FK
--   3. deploy the code
--
-- Step 2 MUST land before step 3. credit_ledger_idempotency_key_key is what makes
-- applyCreditAdjustment idempotent: its claim INSERT relies on a targetless
-- ON CONFLICT DO NOTHING hitting this unique index. Without the index there is no
-- conflict to hit, so a redelivered Stripe event, a retried admin grant, or a
-- replayed sampler cycle would each apply TWICE. The control plane logs a loud
-- error at boot if the index is missing (see billingGuard.ts), but the ordering
-- above is the actual guarantee.
--
-- Idempotent and safe to re-run.

-- Dedup key for every money write. UNIQUE, and correctness depends on it.
-- Built as an index first, then promoted to the constraint drizzle's snapshot
-- expects; the promotion is metadata-only and takes no meaningful lock.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_idempotency_key_key
  ON credit_ledger (idempotency_key);

-- Promote only when the index is not already owned by a constraint. Checked
-- explicitly rather than caught: re-running raises "index is already associated
-- with a constraint", whose SQLSTATE is easy to get wrong, and a swallowed
-- exception here would hide a genuine failure to create the dedup key.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'credit_ledger'::regclass
       AND conname  = 'credit_ledger_idempotency_key_key'
  ) THEN
    ALTER TABLE credit_ledger
      ADD CONSTRAINT credit_ledger_idempotency_key_key
      UNIQUE USING INDEX credit_ledger_idempotency_key_key;
  END IF;
END $$;

-- Reconciliation lookups: "what have we already done about this Stripe object".
-- Read by the refund/dispute resolver and by grantedMicrosFor's clawback clamp.
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_ext_ref_idx
  ON credit_ledger (external_ref);

-- Validate the FK that 0024 added as NOT VALID. This scans the table, but under
-- SHARE UPDATE EXCLUSIVE, which does NOT block reads or writes.
ALTER TABLE credit_ledger VALIDATE CONSTRAINT credit_ledger_org_id_bauth_organization_id_fk;
