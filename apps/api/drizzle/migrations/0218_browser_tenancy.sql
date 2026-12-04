-- Owner tags and sealed profiles for platform customers, who run all of their own users
-- under one organization (browsers/metadata.ts, browsers/profiles.ts).
--
-- browser_profiles.exportable: false = a sealed profile, whose state loads into browsers and
-- takes saves but is never downloaded. browser_profiles.metadata and browsers.metadata: the
-- caller's string tags, null when none. Expand-only: every existing profile stays exportable
-- (a constant default, so the ADD COLUMN rewrites nothing), and a nullable column with no
-- default is a catalog-only ADD COLUMN.
--
-- browser_profiles is a GLOBAL table on the pt_global publication: a subscriber must have the
-- columns before the home database publishes a row carrying them, or that subscription stops
-- with "missing replicated column". infra/deploy-bundle.sh migrates subscriber regions before
-- the home node. browsers is regional.
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "exportable" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "browser_profiles" ADD COLUMN IF NOT EXISTS "metadata" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "metadata" jsonb;--> statement-breakpoint
-- A seal is one way, for every writer: the API never writes true over false, and this refuses
-- it from anything else (a later bug, an operator's UPDATE). Rows applied by logical
-- replication on a subscriber do not fire it (an ORIGIN trigger), so replication never stops on it.
CREATE OR REPLACE FUNCTION browser_profile_seal_is_permanent() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.exportable = false AND NEW.exportable = true THEN
    RAISE EXCEPTION 'browser profile % is sealed: exportable cannot be set back to true', OLD.id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE OR REPLACE TRIGGER trg_browser_profile_seal_is_permanent
  BEFORE UPDATE OF exportable ON "browser_profiles"
  FOR EACH ROW
  EXECUTE FUNCTION browser_profile_seal_is_permanent();
