-- Browser profile accounts (browsers/profiles.ts, browsers/profileLease.ts): a saved profile as
-- one user account of a platform customer.
--
-- browser_profiles.external_id: the caller's own id for a profile (its account id), unique in the
-- org, so a create that names one already there answers that profile and a create retried after
-- a lost answer converges. browser_profiles.exclusive_browser_id: the browser that holds the
-- profile (a create with exclusive: true) until it is deleted; any other create from the profile
-- is refused with 409 profile_in_use naming it. Expand-only: nullable columns with no default are
-- catalog-only ADD COLUMNs.
--
-- Their indexes are built CONCURRENTLY in the hand lane
-- (apps/api/migrations/2026-12-05-browser-profiles-accounts.sql): browser_profiles exists, so a
-- plain build here would hold its write lock (src/db/lint-migrations.ts R1).
--
-- browser_profiles is a GLOBAL table on the pt_global publication: a subscriber must have the
-- columns before the home database publishes a row carrying them, or that subscription stops with
-- "missing replicated column". infra/deploy-bundle.sh migrates subscriber regions before the home
-- node.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "external_id" text;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "exclusive_browser_id" text;
