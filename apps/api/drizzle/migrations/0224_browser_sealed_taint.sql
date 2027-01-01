-- A browser created from a sealed profile (exportable: false) is marked, and never unmarked:
-- browsers.sealed_at. Such a browser saves only into sealed profiles (browsers/profiles.ts
-- saveProfile), so a sealed profile's state can no longer be copied into an exportable profile
-- and downloaded from there. browsers.sandbox_touched_at: set the first time the sandbox API lets a
-- call reach the browser's guest; a sealed profile never loads into a touched browser. Expand-only:
-- nullable columns with no default are catalog-only ADDs. browsers is regional.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "sealed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "sandbox_touched_at" timestamp with time zone;
