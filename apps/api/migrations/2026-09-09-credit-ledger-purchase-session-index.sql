-- Legacy checkout grants used event-id keys, so a second Stripe Event for the
-- same checkout must probe the stored checkout session as well as the new
-- business key. This partial expression index keeps that compatibility lookup
-- off the global hot credit_ledger scan. CONCURRENTLY is required here because
-- the ledger is written continuously in live environments.
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_purchase_checkout_session_idx
  ON credit_ledger ((metadata->>'checkout_session'))
  WHERE type = 'purchase';
