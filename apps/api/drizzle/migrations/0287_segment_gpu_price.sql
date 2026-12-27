-- The GPU model and per-GPU-hour price a usage segment covers (apps/api/src/billingSegments.ts), frozen for the whole
-- segment as its CPU, RAM and disk prices are. NULL on every existing segment: its GPU-seconds were recorded without
-- a price and stay that way. Nullable columns with no default are catalog-only ADDs, and neither is indexed, so the
-- settlements' updates stay HOT (billingSegmentSchema.test.ts). Expand-only.
ALTER TABLE "billing_usage_segments" ADD COLUMN IF NOT EXISTS "gpu_model" text;--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD COLUMN IF NOT EXISTS "gpu_price_micros" bigint;
