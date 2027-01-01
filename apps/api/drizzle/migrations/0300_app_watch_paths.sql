-- Apps: which files of its repository a push has to touch to deploy an app, and the last push that touched none of
-- them (src/apps/watchPaths.ts).
--
-- Expand-only, both null for every app there is: every push deploys. Code from before this migration keeps working,
-- and deploys every push. One small value each: at most 20 paths, and one push, that the next one takes the place of.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "watch_paths" jsonb;--> statement-breakpoint
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "skipped_push" jsonb;
