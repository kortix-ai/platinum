ALTER TABLE "billing_events" ADD COLUMN "gpu_secs" bigint;--> statement-breakpoint
ALTER TABLE "billing_usage_segments" ADD COLUMN "gpus" integer DEFAULT 0 NOT NULL;