CREATE TABLE IF NOT EXISTS "billing_invoices" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"number" text,
	"status" text NOT NULL,
	"amount_due_cents" integer DEFAULT 0 NOT NULL,
	"amount_paid_cents" integer DEFAULT 0 NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"hosted_url" text,
	"pdf_url" text,
	"source" text DEFAULT 'other' NOT NULL,
	"order_id" text,
	"topup_attempt_id" text,
	"payment_intent_id" text,
	"stripe_customer_id" text,
	"issued_at" timestamp with time zone,
	"due_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "topup_attempts" ADD COLUMN "charge_mode" text DEFAULT 'payment_intent' NOT NULL;--> statement-breakpoint
ALTER TABLE "topup_attempts" ADD COLUMN "stripe_invoice_id" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_invoices" ADD CONSTRAINT "billing_invoices_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_invoices_org_time_idx" ON "billing_invoices" USING btree ("org_id","issued_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_invoices_order_idx" ON "billing_invoices" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_invoices_attempt_idx" ON "billing_invoices" USING btree ("topup_attempt_id");--> statement-breakpoint
ALTER TABLE "topup_attempts" ADD CONSTRAINT "topup_attempts_invoice_key" UNIQUE("stripe_invoice_id");