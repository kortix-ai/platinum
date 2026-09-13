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
CREATE TABLE IF NOT EXISTS "billing_usage_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"schema_version" integer NOT NULL,
	"meter" text NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"user_id" text,
	"usage_ts" timestamp with time zone NOT NULL,
	"quantity" bigint NOT NULL,
	"unit" text NOT NULL,
	"settlement_ref" text NOT NULL,
	"settlement_from" bigint NOT NULL,
	"settlement_to" bigint NOT NULL,
	"payload" jsonb NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"attempt" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"first_sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_outbox_state_ck" CHECK ("billing_usage_outbox"."state" in ('pending', 'delivering', 'delivered', 'quarantined')),
	CONSTRAINT "billing_usage_outbox_attempt_ck" CHECK ("billing_usage_outbox"."attempt" >= 0),
	CONSTRAINT "billing_usage_outbox_payload_ck" CHECK ("billing_usage_outbox"."payload"->>'id' = "billing_usage_outbox"."id" and ("billing_usage_outbox"."payload"->'data'->>'quantity')::bigint = "billing_usage_outbox"."quantity"),
	CONSTRAINT "billing_usage_outbox_quantity_ck" CHECK ("billing_usage_outbox"."quantity" > 0),
	CONSTRAINT "billing_usage_outbox_settlement_ck" CHECK ("billing_usage_outbox"."settlement_from" >= 0 and "billing_usage_outbox"."settlement_to" > "billing_usage_outbox"."settlement_from" and "billing_usage_outbox"."quantity" = "billing_usage_outbox"."settlement_to" - "billing_usage_outbox"."settlement_from")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_delivery_idx" ON "billing_usage_outbox" USING btree ("state","available_at","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_org_delivery_idx" ON "billing_usage_outbox" USING btree ("state","org_id","available_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_lease_idx" ON "billing_usage_outbox" USING btree ("state","lease_expires_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_outbox_reconcile_idx" ON "billing_usage_outbox" USING btree ("org_id","meter","usage_ts");