-- Apps: the ports an app answers on beside its main one, by name (src/apps/schema.ts, ReleaseConfig.ports).
--
-- Expand-only. Nullable with no default, so the ADD is catalog-only, and code
-- from before this migration keeps working.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "ports" jsonb;
