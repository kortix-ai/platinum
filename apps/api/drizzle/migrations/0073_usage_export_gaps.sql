CREATE TABLE IF NOT EXISTS "billing_usage_export_gaps" (
	"org_id" text NOT NULL,
	"meter" text NOT NULL,
	"usage_ts" timestamp with time zone NOT NULL,
	"shed_quantity" bigint NOT NULL,
	"shed_settlements" integer NOT NULL,
	"reason" text NOT NULL,
	"first_shed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_shed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_export_gaps_org_id_meter_usage_ts_pk" PRIMARY KEY("org_id","meter","usage_ts"),
	CONSTRAINT "billing_usage_export_gaps_quantity_ck" CHECK ("billing_usage_export_gaps"."shed_quantity" > 0 and "billing_usage_export_gaps"."shed_settlements" > 0)
);
--> statement-breakpoint
ALTER TABLE "billing_usage_outbox" ADD COLUMN "first_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "billing_usage_outbox" ADD CONSTRAINT "billing_usage_outbox_payload_ck" CHECK ("billing_usage_outbox"."payload"->>'id' = "billing_usage_outbox"."id" and ("billing_usage_outbox"."payload"->'data'->>'quantity')::bigint = "billing_usage_outbox"."quantity");