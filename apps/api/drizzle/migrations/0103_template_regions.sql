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
CREATE INDEX IF NOT EXISTS "template_regions_region_state_idx" ON "template_regions" USING btree ("region","state");