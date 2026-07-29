CREATE TABLE IF NOT EXISTS "billing_tier_grants" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"from_tier" text,
	"to_tier" text NOT NULL,
	"rank" integer NOT NULL,
	"mode" text NOT NULL,
	"snapshot" jsonb DEFAULT '{}'::jsonb,
	"actor_type" text DEFAULT 'system' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_tier_grants" ADD CONSTRAINT "billing_tier_grants_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_tier_grants_org_time_idx" ON "billing_tier_grants" USING btree ("org_id","created_at" DESC NULLS FIRST);