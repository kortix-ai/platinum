-- Apps: health without HTTP (src/apps/health.ts). A command to ask by, or, with neither it nor a path, whether the
-- program runs.
--
-- Expand-only, and both are catalog-only: code from before this migration
-- writes a path to every row, and nothing writes null before the API takes it.
ALTER TABLE "apps" ALTER COLUMN "health_path" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "health_cmd" jsonb;
