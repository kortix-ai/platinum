CREATE TABLE IF NOT EXISTS "org_auto_tier" (
	"org_id" text PRIMARY KEY NOT NULL,
	"tier" text NOT NULL,
	"rank" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "org_auto_tier" ADD CONSTRAINT "org_auto_tier_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
