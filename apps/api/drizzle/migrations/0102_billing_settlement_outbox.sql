CREATE TABLE IF NOT EXISTS "billing_settlement_claims" (
	"key" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_settlement_outbox" (
	"key" text PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"period_start" timestamp with time zone NOT NULL,
	"micros" bigint NOT NULL,
	"settles" integer DEFAULT 1 NOT NULL,
	"enforced" boolean NOT NULL,
	"accrue" boolean NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"shipped_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_settlement_outbox_pending_idx" ON "billing_settlement_outbox" USING btree ("created_at") WHERE "billing_settlement_outbox"."shipped_at" IS NULL;