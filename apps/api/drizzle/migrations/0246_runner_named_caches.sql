-- Named runner caches (src/runners/apiCaches.ts). Expand-only.
--
-- runner_sticky_leases.mount_path / finished_at: a named cache's copy records
-- where its runner VM mounts it and when POST /v1/sandboxes/:id/runner/finish
-- ended it. Nullable, no default: catalog-only ADD COLUMNs, null on every
-- sticky-disk copy.
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "mount_path" text;--> statement-breakpoint
ALTER TABLE "runner_sticky_leases" ADD COLUMN IF NOT EXISTS "finished_at" timestamp with time zone;
