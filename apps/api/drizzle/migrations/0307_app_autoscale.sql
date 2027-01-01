-- Apps: the range in which the platform moves an app's number of VMs by itself (apps.autoscale), and what it last did
-- about it (app_runtime.autoscale). See src/apps/autoscale.ts.
--
-- Expand-only. Nullable with no default, so each ADD is catalog-only, and code
-- from before this migration keeps working.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "autoscale" jsonb;--> statement-breakpoint
ALTER TABLE "app_runtime" ADD COLUMN IF NOT EXISTS "autoscale" jsonb;
