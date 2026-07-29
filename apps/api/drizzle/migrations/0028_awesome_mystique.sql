CREATE TABLE IF NOT EXISTS "billing_milestone_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"milestone" text NOT NULL,
	"org_id" text NOT NULL,
	"user_id" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_milestone_claim_org" UNIQUE("milestone","org_id"),
	CONSTRAINT "billing_milestone_claim_user" UNIQUE("milestone","user_id")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_milestone_claims" ADD CONSTRAINT "billing_milestone_claims_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "billing_tier_grants_observe_once" ON "billing_tier_grants" USING btree ("org_id","to_tier") WHERE mode = 'observe';