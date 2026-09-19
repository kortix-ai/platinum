ALTER TABLE "sandboxes" ADD COLUMN "billable_since" timestamp with time zone;--> statement-breakpoint
-- TIME SPENT PARKED IS NOT BILLED LATER.
--
-- The uptime sampler bills only running / stopping (compute and storage) and
-- stopped (storage). A sandbox parked in any other state (failed-start,
-- archived, migrating, ...) is skipped, so its watermark stops moving; when it
-- comes back, settlement used to catch up the whole parked span, up to
-- billing.max_arrears_secs. billable_since records the instant the sandbox LEFT
-- a non-billed state, and settlement floors both watermark bases there.
--
-- A trigger rather than application code: sandbox state is written from dozens
-- of sites, several of them raw SQL CASE expressions, and a stamp that one site
-- forgets bills that site's customers for the gap.
CREATE OR REPLACE FUNCTION sandbox_stamp_billable_since() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.state NOT IN ('running', 'stopping', 'stopped') THEN
    NEW.billable_since := now();
  END IF;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER trg_sandbox_billable_since
  BEFORE UPDATE OF state ON "sandboxes"
  FOR EACH ROW
  WHEN (OLD.state IS DISTINCT FROM NEW.state)
  EXECUTE FUNCTION sandbox_stamp_billable_since();
