CREATE TABLE IF NOT EXISTS "billing_usage_export_rollup" (
	"org_id" text NOT NULL,
	"meter" text NOT NULL,
	"usage_ts" timestamp with time zone NOT NULL,
	"delivered_quantity" bigint NOT NULL,
	"delivered_events" bigint NOT NULL,
	"first_delivered_at" timestamp with time zone NOT NULL,
	"last_delivered_at" timestamp with time zone NOT NULL,
	"pruned_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_export_rollup_org_id_meter_usage_ts_pk" PRIMARY KEY("org_id","meter","usage_ts"),
	CONSTRAINT "billing_usage_export_rollup_quantity_ck" CHECK ("billing_usage_export_rollup"."delivered_quantity" > 0 and "billing_usage_export_rollup"."delivered_events" > 0)
);
--> statement-breakpoint
ALTER TABLE "billing_usage_outbox" ADD COLUMN "defer_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_undelivered_idx" ON "billing_usage_outbox" USING btree ("created_at") WHERE state <> 'delivered';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_retention_idx" ON "billing_usage_outbox" USING btree ("delivered_at") WHERE state = 'delivered';--> statement-breakpoint
ALTER TABLE "billing_usage_outbox" ADD CONSTRAINT "billing_usage_outbox_defer_ck" CHECK ("billing_usage_outbox"."defer_count" >= 0);