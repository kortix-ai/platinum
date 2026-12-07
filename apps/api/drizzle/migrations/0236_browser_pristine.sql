-- browsers.pristine_at: set by the create at row insert, from the release that records
-- sandbox_touched_at on every sandbox-gate pass (0225), and never after. A sealed load-profile
-- needs it set and sandbox_touched_at unset (browsers/profiles.ts markSealedForLoad): a browser made
-- before that release, or touched through a control plane without the gate during the deploy's
-- overlap, may hold something the sandbox API left behind, so it is refused. No backfill on purpose:
-- existing rows stay NULL. Expand-only: a nullable column with no default is a catalog-only ADD.
-- browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "pristine_at" timestamp with time zone;
