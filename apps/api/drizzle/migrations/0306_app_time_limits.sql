-- Apps: how many minutes a release may take to start, and its release command to run (src/apps/limits.ts).
--
-- Expand-only. Nullable with no default, so each ADD is catalog-only, and code from before this migration keeps
-- working: it does not read them.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "start_timeout_minutes" integer;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "release_timeout_minutes" integer;
