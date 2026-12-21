CREATE TABLE "billing_usage_invoices" (
	"org_id" text NOT NULL,
	"month" timestamp with time zone NOT NULL,
	"state" text DEFAULT 'issuing' NOT NULL,
	"reason" text,
	"lines" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"usage_cents" integer DEFAULT 0 NOT NULL,
	"stripe_customer_id" text,
	"stripe_invoice_id" text,
	"invoice_number" text,
	"issued_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_invoices_org_id_month_pk" PRIMARY KEY("org_id","month"),
	CONSTRAINT "billing_usage_invoices_state_ck" CHECK ("billing_usage_invoices"."state" in ('issuing', 'issued', 'skipped', 'stuck'))
);
--> statement-breakpoint
CREATE TABLE "billing_usage_region_reports" (
	"org_id" text NOT NULL,
	"month" timestamp with time zone NOT NULL,
	"region" text NOT NULL,
	"usage" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"total_micros" numeric(38, 6) DEFAULT '0' NOT NULL,
	"reported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_region_reports_org_id_month_region_pk" PRIMARY KEY("org_id","month","region")
);
--> statement-breakpoint
ALTER TABLE "billing_usage_invoices" ADD CONSTRAINT "billing_usage_invoices_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "billing_usage_region_reports" ADD CONSTRAINT "billing_usage_region_reports_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "billing_usage_invoices_month_idx" ON "billing_usage_invoices" USING btree ("month","state");--> statement-breakpoint
CREATE INDEX "billing_usage_region_reports_month_idx" ON "billing_usage_region_reports" USING btree ("month","region");