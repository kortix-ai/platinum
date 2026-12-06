-- A starting browser's sandbox is not billed until the browser is handed out (billingHold.ts).
--
-- sandbox_billing_watermark.held: set by the sandbox create when the browsers service asks (its
-- service channel only), read by the usage sampler's candidate walk (billing.ts: w.held IS NOT TRUE),
-- lifted at the hand-out. Null for every other sandbox. A nullable column with no default: a
-- catalog-only ADD COLUMN, null for every existing row. Expand-only.
--
-- Numbered 0243 behind 0242_volume_commit_redactions, stamped after it: renumber if another lands first.
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN IF NOT EXISTS "held" boolean;
