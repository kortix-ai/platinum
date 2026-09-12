-- Snapshot and backup bytes deliberately exclude attached volumes.  Preserve
-- only the attachment description so same-sandbox restore can replay Shared
-- mounts from control-plane state.  The non-null empty default is expand-safe
-- for the host completion handler during a rolling deploy.
ALTER TABLE "snapshots"
  ADD COLUMN IF NOT EXISTS "volume_attachment_manifest" jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE "sandboxes"
  ADD COLUMN IF NOT EXISTS "backup_volume_attachment_manifest" jsonb NOT NULL DEFAULT '[]'::jsonb;
