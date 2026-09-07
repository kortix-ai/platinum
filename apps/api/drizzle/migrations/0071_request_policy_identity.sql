ALTER TABLE "billing_request_watermarks" ADD COLUMN "accumulators_enabled" boolean;--> statement-breakpoint
ALTER TABLE "billing_request_watermarks" ADD COLUMN "enforced" boolean;
