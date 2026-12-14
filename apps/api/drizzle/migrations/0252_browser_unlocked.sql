-- browsers.unlocked_at: set by the create at row insert when the browser starts unlocked (browsers/unlocked.ts:
-- its org's browserUnlocked grant, and nothing the in-VM isolation protects), never after. A load-profile refuses a
-- browser that has it (browsers/profiles.ts), so no profile's sessions land in a Chromium with site isolation off.
-- Expand-only: a nullable column with no default is a catalog-only ADD; existing rows stay NULL (locked).
-- browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "unlocked_at" timestamp with time zone;
