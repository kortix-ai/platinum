-- A starting browser's sandbox is not billed until the browser is handed out (billingHold.ts).
--
-- sandbox_billing_watermark.held: set by the sandbox create when the browsers service asks (its
-- service channel only), read by the usage sampler's candidate walk (billing.ts: w.held IS NOT TRUE),
-- lifted at the hand-out. Null for every other sandbox. A nullable column with no default: a
-- catalog-only ADD COLUMN, null for every existing row. Expand-only.
--
-- Numbered 0240 behind 0239_browser_warm_pool (#4124), stamped after it.
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN IF NOT EXISTS "held" boolean;
