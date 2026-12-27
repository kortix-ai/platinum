-- Apps: what starts an app in place of its image's own command (src/apps/startCmd.ts).
--
-- Expand-only. Nullable with no default, so the ADD is catalog-only, and code
-- from before this migration keeps working.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "start_cmd" jsonb;
