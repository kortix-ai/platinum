-- Apps: the volumes the next release of an app mounts (src/apps/volumes.ts),
-- and which sandbox mounts may only be of a shared volume.
--
-- Expand-only. Constant defaults, so each ADD is catalog-only, and code from
-- before this migration keeps working on the same tables.
ALTER TABLE "apps" ADD COLUMN IF NOT EXISTS "volumes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN IF NOT EXISTS "needs_shared" boolean DEFAULT false NOT NULL;
