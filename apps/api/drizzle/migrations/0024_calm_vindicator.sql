-- NOTE: the three DROP CONSTRAINT statements below use IF EXISTS. Prod was built
-- with drizzle push plus hand-written SQL, so a constraint may carry a different
-- name than the generated one; without IF EXISTS the whole deploy aborts.
CREATE TABLE IF NOT EXISTS "billing_notifications" (
	"org_id" text NOT NULL,
	"kind" text NOT NULL,
	"notified_at" timestamp with time zone DEFAULT now() NOT NULL,
	"balance_at_notify" bigint,
	"cleared_at" timestamp with time zone,
	CONSTRAINT "billing_notifications_org_id_kind_pk" PRIMARY KEY("org_id","kind")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"stripe_session_id" text,
	"stripe_customer_id" text,
	"pack_id" text NOT NULL,
	"quoted_charge_cents" integer NOT NULL,
	"quoted_credit_micros" bigint NOT NULL,
	"currency" text DEFAULT 'usd' NOT NULL,
	"pack_snapshot" jsonb DEFAULT '{}'::jsonb,
	"state" text DEFAULT 'quoted' NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_orders_session_key" UNIQUE("stripe_session_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "billing_payment_methods" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"stripe_payment_method_id" text NOT NULL,
	"stripe_customer_id" text NOT NULL,
	"brand" text,
	"last4" text,
	"exp_month" integer,
	"exp_year" integer,
	"is_default" boolean DEFAULT false NOT NULL,
	"detached_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "billing_pm_stripe_id_key" UNIQUE("stripe_payment_method_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "org_tombstones" (
	"org_id" text PRIMARY KEY NOT NULL,
	"name" text,
	"email" text,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_by" text,
	"reason" text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sandbox_billing_watermark" (
	"sandbox_id" text PRIMARY KEY NOT NULL,
	"billed_through" timestamp with time zone NOT NULL,
	"storage_billed_through" timestamp with time zone,
	"finalized_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "topup_attempts" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"trigger_balance_micros" bigint NOT NULL,
	"threshold_micros" bigint NOT NULL,
	"target_micros" bigint NOT NULL,
	"charge_cents" integer NOT NULL,
	"credit_micros" bigint NOT NULL,
	"stripe_payment_intent_id" text,
	"stripe_idempotency_key" text NOT NULL,
	"payment_method_id" text,
	"failure_code" text,
	"failure_message" text,
	"granted_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "topup_attempts_pi_key" UNIQUE("stripe_payment_intent_id"),
	CONSTRAINT "topup_attempts_idem_key" UNIQUE("stripe_idempotency_key")
);
--> statement-breakpoint
ALTER TABLE "billing_customers" DROP CONSTRAINT IF EXISTS "billing_customers_org_id_bauth_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "credit_accounts" DROP CONSTRAINT IF EXISTS "credit_accounts_org_id_bauth_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "credit_ledger" DROP CONSTRAINT IF EXISTS "credit_ledger_org_id_bauth_organization_id_fk";
--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "auto_topup_payment_method_id" text;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "auto_topup_suspended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "credit_accounts" ADD COLUMN "auto_topup_suspended_reason" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "actor_id" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "actor_type" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "credit_ledger" ADD COLUMN "external_ref" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_notifications" ADD CONSTRAINT "billing_notifications_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_orders" ADD CONSTRAINT "billing_orders_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_payment_methods" ADD CONSTRAINT "billing_payment_methods_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "org_tombstones" ADD CONSTRAINT "org_tombstones_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "topup_attempts" ADD CONSTRAINT "topup_attempts_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_orders_org_time_idx" ON "billing_orders" USING btree ("org_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_orders_state_idx" ON "billing_orders" USING btree ("state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "billing_pm_org_idx" ON "billing_payment_methods" USING btree ("org_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "topup_attempts_org_time_idx" ON "topup_attempts" USING btree ("org_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "topup_attempts_state_idx" ON "topup_attempts" USING btree ("state");--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "billing_customers" ADD CONSTRAINT "billing_customers_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "credit_accounts" ADD CONSTRAINT "credit_accounts_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "credit_ledger" ADD CONSTRAINT "credit_ledger_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action NOT VALID;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
-- NOTE: credit_ledger is a HOT table (one row per balance change, written by the
-- 60s sampler debit, every purchase, every top-up). Its two index builds and its
-- FK validation are deliberately NOT here: a non-concurrent CREATE INDEX inside
-- this transactional migrator holds a lock for the whole build and blocks writers.
-- They live in apps/api/migrations/2026-07-25-credit-ledger-indexes.sql and are
-- applied with psql AFTER db:migrate and BEFORE the deploy that needs them.

-- ─────────────────────────────────────────────────────────────────────────────
-- Hand-added below. drizzle-kit cannot express partial indexes or data moves.
-- Every statement BELOW THIS LINE is idempotent and safe to re-run (the
-- drizzle-generated DDL above is not).
-- ─────────────────────────────────────────────────────────────────────────────

-- AT MOST ONE in-flight auto top-up per org, enforced by the DATABASE.
-- This is the guard that makes the 60s sweep safe: without it, a sweep firing
-- again before the first PaymentIntent's webhook lands would open a second
-- attempt and charge the customer twice for one shortfall. A leader lock is not
-- sufficient (the leader can be split-brained); a partial unique index is.
CREATE UNIQUE INDEX IF NOT EXISTS "topup_attempts_one_inflight_idx"
  ON "topup_attempts" ("org_id") WHERE "state" IN ('pending', 'processing');--> statement-breakpoint

-- Seed the metering watermark from the anchor the sampler uses TODAY
-- (MAX(billing_events.ts) over this sandbox's own uptime/create rows).
-- MANDATORY, not an optimisation: the sampler INNER JOINs this table, so any live
-- sandbox missing a row is invisible to billing and accrues $0 forever. Seeding
-- from the existing anchor also makes the first post-deploy cycle bill one normal
-- interval instead of a retro-bill. The reconciler adopts stragglers created during
-- the deploy window.
INSERT INTO "sandbox_billing_watermark" ("sandbox_id", "billed_through", "storage_billed_through", "updated_at")
SELECT s.id,
       COALESCE(a.ts, s.created_at),
       COALESCE(a.ts, s.created_at),
       now()
  FROM "sandboxes" s
  LEFT JOIN LATERAL (
    SELECT MAX(be.ts) AS ts
      FROM "billing_events" be
     WHERE be.sandbox_id = s.id
       AND be.event_type IN ('sandbox.uptime', 'sandbox.create')
  ) a ON true
 WHERE s.deleted_at IS NULL
ON CONFLICT ("sandbox_id") DO NOTHING;--> statement-breakpoint

-- Backfill the reaper's grace clock. An org whose balance went negative BEFORE
-- migration 0017 added negative_since has balance < 0 with a NULL clock, and the
-- reaper's `negative_since IS NOT NULL` predicate makes it permanently invisible:
-- the spend gate blocks it from starting anything while whatever it already has
-- running is never stopped. Stamping now() (not the real crossing time, which is
-- unrecoverable) gives those orgs a full fresh grace window rather than an
-- instant stop.
UPDATE "credit_accounts"
   SET "negative_since" = now()
 WHERE "balance_micros" < 0
   AND "negative_since" IS NULL;