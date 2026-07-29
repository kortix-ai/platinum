CREATE TABLE IF NOT EXISTS "billing_promotion_redemptions" (
	"id" text PRIMARY KEY NOT NULL,
	"promotion_id" text NOT NULL,
	"org_id" text NOT NULL,
	"actor_user_id" text,
	"amount_micros" bigint NOT NULL,
	"ledger_id" text,
	"redeemed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_promo_redemption_once" UNIQUE("promotion_id","org_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_promotions" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"code_normalized" text NOT NULL,
	"credit_micros" bigint NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"max_redemptions" integer NOT NULL,
	"redemption_count" integer DEFAULT 0 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"notes" text,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"disabled_at" timestamp with time zone,
	CONSTRAINT "billing_promotions_code_key" UNIQUE("code_normalized")
);
--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "cash_delta_cents" integer;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_promotion_redemptions" ADD CONSTRAINT "billing_promotion_redemptions_promotion_id_billing_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."billing_promotions"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_promotion_redemptions" ADD CONSTRAINT "billing_promotion_redemptions_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_promo_redemption_org_idx" ON "billing_promotion_redemptions" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_promotions_created_idx" ON "billing_promotions" USING btree ("created_at" DESC NULLS FIRST);