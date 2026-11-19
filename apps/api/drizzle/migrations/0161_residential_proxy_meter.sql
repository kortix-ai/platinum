ALTER TABLE "sandbox_egress_cursor" ADD COLUMN "residential_last_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_egress_hourly" ADD COLUMN "residential_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_egress_hourly" ADD COLUMN "residential_settled_bytes" bigint DEFAULT 0 NOT NULL;