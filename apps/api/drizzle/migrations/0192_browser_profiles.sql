CREATE TABLE IF NOT EXISTS "browser_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"name" text NOT NULL,
	"state_enc" jsonb,
	"state_bytes" integer DEFAULT 0 NOT NULL,
	"cookie_count" integer DEFAULT 0 NOT NULL,
	"origins" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"saved_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_profiles_org_name_uniq" ON "browser_profiles" USING btree ("org_id","name");
