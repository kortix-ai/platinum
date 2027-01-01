-- The machine a browser presents, pinned per saved profile (browsers/fingerprint.ts Machine):
-- { "seed": "...", "platform": "linux" | "windows" | "mac" }.
--
-- browsers.fingerprint: the machine each browser presents, written at create, so a save knows
-- what to pin. browser_profiles.fingerprint: the machine the profile is pinned to, set by the
-- first save from a browser and read by every create from the profile. Both nullable with no
-- default: catalog-only ADD COLUMNs.
--
-- The backfill: every profile that exists now was saved, and its browsers started, under the
-- one platform there was, linux, with the profile as the seed (no "seed" = the profile's id).
-- Pinning them to it keeps each one the same machine when browsers.default_platform changes.
-- One row per profile, a few thousand at most. Re-runnable: it touches only unpinned rows.
--
-- browser_profiles is a GLOBAL table on the pt_global publication: a subscriber must have the
-- column before the home database publishes a row carrying it, or that subscription stops with
-- "missing replicated column". infra/deploy-bundle.sh migrates subscriber regions before the
-- home node. The home node's UPDATE then replicates, so a profile created at home in between
-- (null on the subscriber) ends pinned the same in every region. browsers is regional.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "fingerprint" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "fingerprint" jsonb;--> statement-breakpoint
UPDATE "browser_profiles" SET "fingerprint" = '{"platform":"linux"}'::jsonb WHERE "fingerprint" IS NULL;
