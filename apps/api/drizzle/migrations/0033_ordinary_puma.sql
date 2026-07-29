CREATE TABLE IF NOT EXISTS "org_suspensions" (
	"org_id" text PRIMARY KEY NOT NULL,
	"reason" text NOT NULL,
	"suspended_at" timestamp with time zone DEFAULT now() NOT NULL,
	"suspended_by" text,
	"expires_at" timestamp with time zone NOT NULL,
	"cleanup_grace_hours" integer
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "org_suspensions" ADD CONSTRAINT "org_suspensions_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
