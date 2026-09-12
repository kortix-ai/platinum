-- The initial supplementary closure journal was already applied to Development
-- before the live witness was completed.  Keep this additive migration separate
-- so existing databases cannot silently miss the new heartbeat fence fields.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_id" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_fleet_digest" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_state" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_local_mount_generation" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_filesystem_uuid" text;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "juicefs_transport_closure_active_fence" boolean;
ALTER TABLE "juicefs_transport_closures" ADD COLUMN IF NOT EXISTS "status_commands" jsonb NOT NULL DEFAULT '{}';
