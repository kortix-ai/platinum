-- Legacy checkout grants used event-id keys, so a second Stripe Event for the
-- same checkout must probe the stored checkout session as well as the new
-- business key. This partial expression index keeps that compatibility lookup
-- off the global hot credit_ledger scan. CONCURRENTLY is required here because
-- the ledger is written continuously in live environments.
CREATE INDEX CONCURRENTLY IF NOT EXISTS credit_ledger_purchase_checkout_session_idx
  ON credit_ledger ((metadata->>'checkout_session'))
  WHERE type = 'purchase';

-- A zero-clamped dispute has no ledger row, so its reinstatement retry checks
-- the audit marker by dispute id. Keep that exceptional lookup bounded as the
-- retained audit table grows; billingAudit remains best-effort, so absence of
-- the marker still correctly retries rather than acknowledging a possibly
-- unmatched reinstatement.
CREATE INDEX CONCURRENTLY IF NOT EXISTS audit_events_dispute_zero_grant_idx
  ON audit_events (resource_id, created_at DESC)
  WHERE action = 'billing.dispute_nothing_granted'
    AND resource_type = 'dispute';
