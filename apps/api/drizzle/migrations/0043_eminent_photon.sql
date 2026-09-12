CREATE TABLE IF NOT EXISTS "billing_usage_segments" (
	"id" text PRIMARY KEY NOT NULL,
	"sandbox_id" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"bill_state" text NOT NULL,
	"cpu" integer,
	"ram_mb" integer,
	"disk_gb" integer,
	"cpu_price_micros" bigint,
	"ram_price_micros" bigint,
	"storage_price_micros" bigint,
	"cpu_secs" bigint DEFAULT 0 NOT NULL,
	"ram_gib_secs" bigint DEFAULT 0 NOT NULL,
	"storage_gib_secs" bigint DEFAULT 0 NOT NULL,
	"accrued_micros" numeric(38, 6) DEFAULT '0' NOT NULL,
	"billed_secs" bigint DEFAULT 0 NOT NULL,
	"close_reason" text,
	"segment_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_usage_segments" ADD CONSTRAINT "billing_usage_segments_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "billing_usage_segments_sbx_version_uniq" ON "billing_usage_segments" USING btree ("sandbox_id","segment_version");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_sbx_time_idx" ON "billing_usage_segments" USING btree ("sandbox_id","started_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_usage_segments_org_time_idx" ON "billing_usage_segments" USING btree ("org_id","started_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "billing_usage_segments_open_uniq" ON "billing_usage_segments" USING btree ("sandbox_id") WHERE "billing_usage_segments"."ended_at" is null;