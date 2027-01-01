-- Delivery state for auto top-up pause notices, so a claimed notice whose email
-- failed is retried instead of lost. Expand-only: both columns are nullable and
-- nothing reads them before this deploy.
ALTER TABLE "billing_notifications" ADD COLUMN IF NOT EXISTS "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_notifications" ADD COLUMN IF NOT EXISTS "delivery_attempted_at" timestamp with time zone;--> statement-breakpoint
-- Every notice that exists today was sent under the old fire-and-forget path.
-- Mark it delivered, or the first sweep after this deploy would re-send it.
UPDATE "billing_notifications" SET "delivered_at" = "notified_at" WHERE "delivered_at" IS NULL;
