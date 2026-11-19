-- BILLING STATE CHECKS (expand-only). The state columns of topup_attempts,
-- billing_invoices and billing_refund_requests were plain text with the legal
-- set written only in comments and TS unions; nothing stopped a typo'd or
-- future state from being stored and then silently missed by every
-- `state IN (...)` reader (the in-flight index, the daily-cap sum, the panel).
-- The sets below are exactly what the code writes (autoTopup.ts AttemptState,
-- billingInvoices.ts InvoiceStatus, payments.ts + markRefundRequestState).
-- NOT VALID: new writes are checked at once; existing rows are not scanned, so
-- the ALTER takes its lock only briefly and an off-set historical row cannot
-- fail the deploy. VALIDATE later, by hand, once a query shows none exist.
ALTER TABLE "billing_invoices" DROP CONSTRAINT IF EXISTS "billing_invoices_status_ck";--> statement-breakpoint
ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_status_ck" CHECK ("billing_invoices"."status" in ('draft', 'open', 'paid', 'void', 'uncollectible')) NOT VALID;--> statement-breakpoint
ALTER TABLE "billing_refund_requests" DROP CONSTRAINT IF EXISTS "billing_refund_requests_state_ck";--> statement-breakpoint
ALTER TABLE "billing_refund_requests" ADD CONSTRAINT "billing_refund_requests_state_ck" CHECK ("billing_refund_requests"."state" in ('pending', 'succeeded', 'failed')) NOT VALID;--> statement-breakpoint
ALTER TABLE "topup_attempts" DROP CONSTRAINT IF EXISTS "topup_attempts_state_ck";--> statement-breakpoint
ALTER TABLE "topup_attempts" ADD CONSTRAINT "topup_attempts_state_ck" CHECK ("topup_attempts"."state" in ('pending', 'processing', 'succeeded', 'failed', 'requires_action', 'canceled')) NOT VALID;
