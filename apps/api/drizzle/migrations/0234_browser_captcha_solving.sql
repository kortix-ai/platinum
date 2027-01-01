-- CAPTCHA solving for browsers (browsers/captcha.ts).
--
-- browser_captcha_solves is REGIONAL (db/ownership.ts), with its browser and with the
-- billing_events its successes charge. A row is written 'pending' before the solver is asked, so
-- a solve the solver charged for is settled (and billed once, billing_events id
-- bill_captcha:<browser_id>:<solve id>) by the sweep after a crash; 'failed' rows are free;
-- 'passed' rows are widgets that passed while the agent waited (free). The solution is kept sealed
-- (secrets.ts AES-256-GCM) only until the guest takes it (10 minutes at most). New table: its
-- indexes are built empty.
--
-- browsers gains two nullable columns with no default (catalog-only ADD COLUMN, null = off for
-- every existing browser): the create's `captcha` settings and the sha256 of the per-browser token
-- the guest's agent presents. Expand-only.
--
-- Numbered 0234 behind 0233 (browser profile accounts, folded beside it): renumber if another migration lands first.
CREATE TABLE IF NOT EXISTS "browser_captcha_solves" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"browser_id" text NOT NULL,
	"sandbox_id" text,
	"type" text NOT NULL,
	"host" text,
	"mode" text NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"task_id" text,
	"via_exit" boolean DEFAULT false NOT NULL,
	"price_micros" bigint DEFAULT 0 NOT NULL,
	"provider_micros" bigint DEFAULT 0 NOT NULL,
	"solution_enc" jsonb,
	"latency_ms" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "captcha" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "captcha_token_hash" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_captcha_solves_browser_created_idx" ON "browser_captcha_solves" USING btree ("browser_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_captcha_solves_org_created_idx" ON "browser_captcha_solves" USING btree ("org_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_captcha_solves_pending_idx" ON "browser_captcha_solves" USING btree ("updated_at") WHERE "browser_captcha_solves"."status" = 'pending';