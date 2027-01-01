CREATE TABLE IF NOT EXISTS "billing_request_journal" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"user_id" text,
	"ts" timestamp with time zone NOT NULL,
	"unit_price_micros" bigint NOT NULL,
	"rows_enabled" boolean NOT NULL,
	"accumulators_enabled" boolean NOT NULL,
	"enforced" boolean NOT NULL,
	"quantity" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
