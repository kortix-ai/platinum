CREATE TABLE IF NOT EXISTS "region_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "billing_settlement_outbox" ALTER COLUMN "sandbox_id" DROP NOT NULL;--> statement-breakpoint
-- NOT NULL without a default fails on a table that already has rows (a deployment that took 0102 first).
-- Rows that exist are the pre-target flush rows, already shipped; label them and drop the defaults.
ALTER TABLE "billing_settlement_outbox" ADD COLUMN "kind" text NOT NULL DEFAULT 'flush';--> statement-breakpoint
ALTER TABLE "billing_settlement_outbox" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "billing_settlement_outbox" ADD COLUMN "target" text NOT NULL DEFAULT 'debit';--> statement-breakpoint
ALTER TABLE "billing_settlement_outbox" ALTER COLUMN "target" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "billing_settlement_outbox" ADD COLUMN "bump_debited" boolean DEFAULT false NOT NULL;