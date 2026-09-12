ALTER TABLE "cache_node_bootstrap_tokens" ALTER COLUMN "endpoint" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ALTER COLUMN "capacity_bytes" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "inventory" jsonb;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "inventory_reported_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "inventory_source_ip" text;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "install_stage" text;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "install_stage_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "install_failed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "plan" jsonb;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "plan_approved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "cache_node_bootstrap_tokens" ADD COLUMN "plan_approved_by" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "regional_cache_enabled" boolean DEFAULT false NOT NULL;