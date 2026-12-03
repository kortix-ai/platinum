-- ISP mode for Platinum Browsers (apps/api/src/ispPool.ts): a pool of static ISP IPs per
-- country, bought from a provider, the claims that tie one IP to one saved profile (or to one
-- browser without a profile), and the ledger of IP purchases. The three tables are GLOBAL
-- (db/ownership.ts): a profile is global and starts browsers in any region, so the claim that
-- keeps its IP must be one row every region writes through dbGlobal, and the purchase budget is
-- one count. sandbox_egress_hourly (regional) gets the ISP traffic counters (egressMetering.ts).
-- Expand-only: three new tables with their indexes built on zero rows, and two columns with a
-- constant default, which Postgres adds without rewriting the table.

CREATE TABLE IF NOT EXISTS "isp_pool_ips" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"ip" text NOT NULL,
	"country" text NOT NULL,
	"zone" text NOT NULL,
	"state" text DEFAULT 'available' NOT NULL,
	"released_at" timestamp with time zone,
	"last_org_id" text,
	"reserved_org_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "isp_pool_ips_state_check" CHECK ("state" IN ('available', 'claimed', 'retired')),
	CONSTRAINT "isp_pool_ips_country_check" CHECK ("country" ~ '^[a-z]{2}$')
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "isp_claims" (
	"id" text PRIMARY KEY NOT NULL,
	"ip_id" text NOT NULL,
	"org_id" text NOT NULL,
	"profile_id" text,
	"browser_id" text,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	"granted_at" timestamp with time zone,
	"picked_at" timestamp with time zone,
	"prev_released_at" timestamp with time zone,
	"prev_last_org_id" text,
	"billed_through" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"release_reason" text,
	CONSTRAINT "isp_claims_one_holder_check" CHECK (num_nonnulls("profile_id", "browser_id") = 1)
);
--> statement-breakpoint
-- Every purchase asked of a provider, written before the provider is called (ispSweep.ts topUp).
CREATE TABLE IF NOT EXISTS "isp_purchases" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"zone" text NOT NULL,
	"country" text NOT NULL,
	"requested" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"bought" integer,
	"ips" jsonb,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	CONSTRAINT "isp_purchases_status_check" CHECK ("status" IN ('pending', 'bought', 'failed')),
	CONSTRAINT "isp_purchases_country_check" CHECK ("country" ~ '^[a-z]{2}$'),
	CONSTRAINT "isp_purchases_requested_check" CHECK ("requested" > 0)
);
--> statement-breakpoint
-- A browser's sandbox on a static ISP IP: its upstream bytes, apart from residential_bytes.
ALTER TABLE "sandbox_egress_hourly" ADD COLUMN IF NOT EXISTS "isp_bytes" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "sandbox_egress_hourly" ADD COLUMN IF NOT EXISTS "isp_settled_bytes" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "isp_claims" ADD CONSTRAINT "isp_claims_ip_id_isp_pool_ips_id_fk" FOREIGN KEY ("ip_id") REFERENCES "public"."isp_pool_ips"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "isp_claims" ADD CONSTRAINT "isp_claims_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
-- One row per provider IP.
CREATE UNIQUE INDEX IF NOT EXISTS "isp_pool_ips_provider_ip_uniq" ON "isp_pool_ips" USING btree ("provider","ip");
--> statement-breakpoint
-- The claim's pick: free IPs of one country.
CREATE INDEX IF NOT EXISTS "isp_pool_ips_pick_idx" ON "isp_pool_ips" USING btree ("country","state");
--> statement-breakpoint
-- THE guarantee: an IP has at most one open claim, so it is never held by two orgs at once.
CREATE UNIQUE INDEX IF NOT EXISTS "isp_claims_open_ip_uniq" ON "isp_claims" USING btree ("ip_id") WHERE "released_at" IS NULL;
--> statement-breakpoint
-- A profile holds at most one IP; so does a browser without a profile.
CREATE UNIQUE INDEX IF NOT EXISTS "isp_claims_open_profile_uniq" ON "isp_claims" USING btree ("profile_id") WHERE "released_at" IS NULL AND "profile_id" IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "isp_claims_open_browser_uniq" ON "isp_claims" USING btree ("browser_id") WHERE "released_at" IS NULL AND "browser_id" IS NOT NULL;
--> statement-breakpoint
-- The idle sweep: open claims by last use. (The billing sweep reads every claim with an
-- unbilled hour: the open ones, and a released one until its last hour is charged. A pool is
-- hundreds of IPs, so that is a small scan, and it needs no index of its own.)
CREATE INDEX IF NOT EXISTS "isp_claims_open_last_used_idx" ON "isp_claims" USING btree ("last_used_at") WHERE "released_at" IS NULL;
--> statement-breakpoint
-- The monthly purchase budget: this month's rows.
CREATE INDEX IF NOT EXISTS "isp_purchases_created_idx" ON "isp_purchases" USING btree ("created_at");
