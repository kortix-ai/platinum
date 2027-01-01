-- Full browser profiles (browsers/profiles.ts, browsers/profileArchive.ts): a profile holds either
-- a storageState (format 'state', as before) or the whole Chromium user-data-dir (format 'full'),
-- kept as sealed archives in object storage, one object per version.
--
-- browser_profiles.format: 'state' or 'full', default 'state', so every existing profile reads as
-- it did. archives: the kept versions (object, sealed data key, sizes, the Chromium that wrote
-- it), newest last; archive_version: the one a browser loads; archive_seq: the last version number
-- given out, so two saves never share one. Expand-only: constant defaults and a nullable column
-- with none are catalog-only ADD COLUMNs.
--
-- browser_profiles is a GLOBAL table on the pt_global publication: a subscriber must have the
-- columns before the home database publishes a row carrying them, or that subscription stops
-- with "missing replicated column". infra/deploy-bundle.sh migrates subscriber regions before
-- the home node.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "format" text DEFAULT 'state' NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "archive_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "archive_version" integer;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "archives" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_profiles" ADD CONSTRAINT "browser_profiles_format_check" CHECK ("format" IN ('state', 'full')) NOT VALID;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
ALTER TABLE "browser_profiles" VALIDATE CONSTRAINT "browser_profiles_format_check";
