-- Persist profiles (browsers/persist.ts, browsers/profileLease.ts): a browser created with
-- `persist: true` saves itself into its profile at every stop the API makes, and holds the profile
-- until it is deleted.
--
-- The hold itself is browser_profiles.exclusive_browser_id (0233): one column names a profile's
-- holder, whether a persist create or an exclusive one took it, so this adds nothing to the global
-- table. browsers.profile_id: the profile the create started from; persist: whether it saves back
-- into it; last_persist_at / last_persist_error: the outcome of the latest save at a stop;
-- persist_claim / persist_claim_at: the one save-before-stop running for the browser, so a pause, a
-- delete and a sweep never save it twice at once. Expand-only: nullable columns and a constant
-- default are catalog-only ADD COLUMNs. browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "profile_id" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "last_persist_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "last_persist_error" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist_claim" text;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "persist_claim_at" timestamp with time zone;
