CREATE TABLE IF NOT EXISTS "billing_usage_period_org" (
	"org_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"accrued_micros" numeric(38, 6) DEFAULT '0' NOT NULL,
	"debited_micros" bigint DEFAULT 0 NOT NULL,
	"settle_count" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_period_org_org_id_period_start_pk" PRIMARY KEY("org_id","period_start")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_usage_period_user" (
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"accrued_micros" numeric(38, 6) DEFAULT '0' NOT NULL,
	"settle_count" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_usage_period_user_org_id_user_id_period_start_pk" PRIMARY KEY("org_id","user_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "org_id" text;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "user_id" text;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "life_cpu_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "life_ram_gib_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "life_storage_gib_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "life_sample_count" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_bucket_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_bucket_key" text;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_cpu" integer;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_ram_mb" integer;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_disk_gb" integer;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_cpu_price_micros" bigint;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_ram_price_micros" bigint;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_storage_price_micros" bigint;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_cpu_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_ram_gib_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_storage_gib_secs" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_sample_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD COLUMN "open_ver" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_usage_period_org" ADD CONSTRAINT "billing_usage_period_org_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_usage_period_user" ADD CONSTRAINT "billing_usage_period_user_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_period_user_org_period_idx" ON "billing_usage_period_user" USING btree ("org_id","period_start");--> statement-breakpoint
ALTER TABLE "sandbox_billing_watermark" ADD CONSTRAINT "sbx_bill_wm_nonneg_chk" CHECK (
    "sandbox_billing_watermark"."life_cpu_secs" >= 0 AND "sandbox_billing_watermark"."life_ram_gib_secs" >= 0 AND "sandbox_billing_watermark"."life_storage_gib_secs" >= 0
    AND "sandbox_billing_watermark"."open_cpu_secs" >= 0 AND "sandbox_billing_watermark"."open_ram_gib_secs" >= 0 AND "sandbox_billing_watermark"."open_storage_gib_secs" >= 0
    AND "sandbox_billing_watermark"."open_sample_count" >= 0 AND "sandbox_billing_watermark"."open_ver" >= 0);