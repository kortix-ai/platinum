-- Apps: scale to zero (src/apps/). Idle minutes before an app's VM sleeps until
-- the next request; null = always on, as every app was before this column.
--
-- Expand-only: nullable with no default, so the ADD is catalog-only, and code
-- from before this migration never reads it.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "sleep_after_minutes" integer;
