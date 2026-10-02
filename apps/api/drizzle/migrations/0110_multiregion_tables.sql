CREATE TABLE IF NOT EXISTS "audit_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_settlement_claims" (
	"key" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_settlement_outbox" (
	"key" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"target" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text,
	"sandbox_id" text,
	"period_start" timestamp with time zone NOT NULL,
	"micros" bigint NOT NULL,
	"settles" integer DEFAULT 1 NOT NULL,
	"bump_debited" boolean DEFAULT false NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"shipped_at" timestamp with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "region_state" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "template_regions" (
	"template_id" text NOT NULL,
	"region" text NOT NULL,
	"bucket" text NOT NULL,
	"manifest_key" text NOT NULL,
	"state" text NOT NULL,
	"chunks_total" integer,
	"chunks_copied" integer,
	"bytes_copied" bigint,
	"error" text,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "template_regions_template_id_region_pk" PRIMARY KEY("template_id","region")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "template_regions" ADD CONSTRAINT "template_regions_template_id_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."templates"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_outbox_created_idx" ON "audit_outbox" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_settlement_outbox_pending_idx" ON "billing_settlement_outbox" USING btree ("created_at") WHERE "billing_settlement_outbox"."shipped_at" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "template_regions_region_state_idx" ON "template_regions" USING btree ("region","state");