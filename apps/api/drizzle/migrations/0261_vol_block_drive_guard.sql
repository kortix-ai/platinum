-- Remove Git readers only after quiet conversion has drained every live
-- block data volume. Do not convert a busy row here. Fail before taking
-- the DDL lock if a fleet still has work for the preceding release.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM volumes WHERE driver = 'vold' AND deleted_at IS NULL
      AND fs_type = 'block' AND kind IS DISTINCT FROM 'cache'
      AND mount_path IS DISTINCT FROM '/' AND sync_mode <> 'drive'
  ) THEN
    RAISE EXCEPTION 'Git block volumes remain. Finish the quiet Git-to-Drive drain on the previous release before retiring Git sync.';
  END IF;
END $$;
--> statement-breakpoint
-- The check closes the race with a late write from the previous release.
-- Bound the exclusive lock during validation, even under the deploy migrator.
SET LOCAL statement_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_block_drive_ck" CHECK (
  "driver" IS DISTINCT FROM 'vold' OR "deleted_at" IS NOT NULL OR "fs_type" <> 'block'
  OR "kind" IS NOT DISTINCT FROM 'cache' OR "mount_path" IS NOT DISTINCT FROM '/' OR "sync_mode" = 'drive'
);
