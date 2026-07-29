CREATE TABLE IF NOT EXISTS "billing_refund_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"payment_intent_id" text NOT NULL,
	"checkout_session_id" text,
	"order_id" text,
	"amount_cents" integer NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"stripe_refund_id" text,
	"stripe_reason" text,
	"reason" text NOT NULL,
	"failure_code" text,
	"failure_message" text,
	"idempotency_key" text NOT NULL,
	"actor_id" text,
	"actor_type" text DEFAULT 'admin' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_refund_requests_refund_key" UNIQUE("stripe_refund_id"),
	CONSTRAINT "billing_refund_requests_idem_key" UNIQUE("idempotency_key")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_refund_requests" ADD CONSTRAINT "billing_refund_requests_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_refund_requests_org_time_idx" ON "billing_refund_requests" USING btree ("org_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_refund_requests_pi_idx" ON "billing_refund_requests" USING btree ("payment_intent_id");