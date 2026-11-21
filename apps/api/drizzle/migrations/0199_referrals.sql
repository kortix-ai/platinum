-- The referral program (apps/api/src/referrals.ts, docs/referrals.md). GLOBAL
-- tables (db/ownership.ts), written through dbGlobal only, beside the money they
-- are paid from. Additive: five new tables, no change to an existing one. No rows
-- are inserted here: a migration also runs on a regional database, where these
-- tables are read-only copies filled by replication (docs/multi-region-db.md,
-- "Adding a global table later", is the operator step that publishes them).
-- No raw IP address or User-Agent is stored: referrals keeps keyed hashes only.
CREATE TABLE "referral_codes" (
	"user_id" text PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "referral_codes_code_ck" CHECK ("referral_codes"."code" ~ '^[a-z0-9]{6,16}$')
);
--> statement-breakpoint
CREATE TABLE "referral_earnings" (
	"id" text PRIMARY KEY NOT NULL,
	"referral_id" text NOT NULL,
	"referrer_user_id" text NOT NULL,
	"referred_org_id" text NOT NULL,
	"source_ledger_id" text NOT NULL,
	"payment_ledger_id" text,
	"kind" text NOT NULL,
	"cash_cents" integer NOT NULL,
	"rate_bp" integer NOT NULL,
	"amount_micros" bigint NOT NULL,
	"state" text NOT NULL,
	"note" text,
	"source_at" timestamp with time zone NOT NULL,
	"hold_from" timestamp with time zone NOT NULL,
	"payout_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"available_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	CONSTRAINT "referral_earnings_kind_ck" CHECK ("referral_earnings"."kind" in ('commission', 'reversal')),
	CONSTRAINT "referral_earnings_state_ck" CHECK ("referral_earnings"."state" in ('pending', 'available', 'in_payout', 'paid', 'rejected_self', 'void')),
	CONSTRAINT "referral_earnings_void_zero_ck" CHECK ("referral_earnings"."state" <> 'void' OR "referral_earnings"."amount_micros" = 0),
	CONSTRAINT "referral_earnings_payout_state_ck" CHECK (("referral_earnings"."state" in ('in_payout', 'paid')) = ("referral_earnings"."payout_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "referral_hits" (
	"code" text NOT NULL,
	"day" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "referral_hits_pkey" PRIMARY KEY("code","day")
);
--> statement-breakpoint
CREATE TABLE "referral_payouts" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"method" text NOT NULL,
	"payout_email" text,
	"target_org_id" text,
	"state" text NOT NULL,
	"client_key" text,
	"reference" text,
	"reject_reason" text,
	"credit_ledger_id" text,
	"decided_by" text,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "referral_payouts_amount_ck" CHECK ("referral_payouts"."amount_micros" > 0),
	CONSTRAINT "referral_payouts_method_ck" CHECK ("referral_payouts"."method" in ('paypal', 'bank', 'credits')),
	CONSTRAINT "referral_payouts_state_ck" CHECK ("referral_payouts"."state" in ('requested', 'paid', 'rejected')),
	CONSTRAINT "referral_payouts_target_ck" CHECK (("referral_payouts"."method" = 'credits') = ("referral_payouts"."target_org_id" IS NOT NULL) AND ("referral_payouts"."method" = 'credits' OR "referral_payouts"."payout_email" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "referrals" (
	"id" text PRIMARY KEY NOT NULL,
	"referrer_user_id" text NOT NULL,
	"referred_user_id" text NOT NULL,
	"referred_org_id" text NOT NULL,
	"code" text NOT NULL,
	"source" text NOT NULL,
	"signup_ip_hash" text,
	"user_agent_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "referrals_not_self_ck" CHECK ("referrals"."referrer_user_id" <> "referrals"."referred_user_id"),
	CONSTRAINT "referrals_source_ck" CHECK ("referrals"."source" in ('cookie', 'body'))
);
--> statement-breakpoint
ALTER TABLE "referral_earnings" ADD CONSTRAINT "referral_earnings_referral_id_referrals_id_fk" FOREIGN KEY ("referral_id") REFERENCES "public"."referrals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "referral_earnings" ADD CONSTRAINT "referral_earnings_payout_id_referral_payouts_id_fk" FOREIGN KEY ("payout_id") REFERENCES "public"."referral_payouts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "referral_codes_code_key" ON "referral_codes" USING btree ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "referral_earnings_source_ledger_key" ON "referral_earnings" USING btree ("source_ledger_id");--> statement-breakpoint
CREATE INDEX "referral_earnings_referrer_state_idx" ON "referral_earnings" USING btree ("referrer_user_id","state");--> statement-breakpoint
CREATE INDEX "referral_earnings_referral_idx" ON "referral_earnings" USING btree ("referral_id");--> statement-breakpoint
CREATE INDEX "referral_earnings_payment_idx" ON "referral_earnings" USING btree ("payment_ledger_id");--> statement-breakpoint
CREATE INDEX "referral_earnings_payout_idx" ON "referral_earnings" USING btree ("payout_id") WHERE "referral_earnings"."payout_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "referral_earnings_pending_idx" ON "referral_earnings" USING btree ("hold_from") WHERE "referral_earnings"."state" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "referral_payouts_one_open_idx" ON "referral_payouts" USING btree ("user_id") WHERE "referral_payouts"."state" = 'requested';--> statement-breakpoint
CREATE UNIQUE INDEX "referral_payouts_client_key_idx" ON "referral_payouts" USING btree ("user_id","client_key") WHERE "referral_payouts"."client_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "referral_payouts_user_idx" ON "referral_payouts" USING btree ("user_id","requested_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "referral_payouts_state_idx" ON "referral_payouts" USING btree ("state","requested_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "referrals_referred_user_key" ON "referrals" USING btree ("referred_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "referrals_referred_org_key" ON "referrals" USING btree ("referred_org_id");--> statement-breakpoint
CREATE INDEX "referrals_referrer_created_idx" ON "referrals" USING btree ("referrer_user_id","created_at" DESC NULLS LAST);