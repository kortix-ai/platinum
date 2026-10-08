-- The stored-bytes budget summed unique_bytes over every live volume of the
-- org, under the org's lock, on every file write. volume_org_usage keeps that
-- sum, maintained by statement triggers on volumes, so the budget reads one
-- row. Expand-only: older code never reads it, and the triggers keep it exact
-- for every writer, old or new.
CREATE TABLE IF NOT EXISTS "volume_org_usage" (
	"org_id" text PRIMARY KEY NOT NULL,
	"unique_bytes" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_upload_held_idx" ON "volume_commit_intents" USING btree ("org_id",COALESCE("finished_at", "lease_expires_at")) WHERE "volume_commit_intents"."upload_id" is not null and "volume_commit_intents"."state" <> 'done' and "volume_commit_intents"."pending_bytes" > 0;--> statement-breakpoint
CREATE OR REPLACE FUNCTION volume_org_usage_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A row counts while it is a live v1 volume that is not a root volume, the
  -- same rows the budget summed. Deltas per org, applied once per statement.
  IF TG_OP = 'INSERT' THEN
    INSERT INTO volume_org_usage AS u (org_id, unique_bytes)
      SELECT org_id, sum(unique_bytes) FROM new_rows
       WHERE driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
       GROUP BY org_id
    ON CONFLICT (org_id) DO UPDATE SET unique_bytes = u.unique_bytes + EXCLUDED.unique_bytes;
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO volume_org_usage AS u (org_id, unique_bytes)
      SELECT org_id, -sum(unique_bytes) FROM old_rows
       WHERE driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
       GROUP BY org_id
    ON CONFLICT (org_id) DO UPDATE SET unique_bytes = u.unique_bytes + EXCLUDED.unique_bytes;
  ELSE
    INSERT INTO volume_org_usage AS u (org_id, unique_bytes)
      SELECT org_id, sum(b) FROM (
        SELECT org_id, unique_bytes AS b FROM new_rows
         WHERE driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
        UNION ALL
        SELECT org_id, -unique_bytes FROM old_rows
         WHERE driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
      ) d GROUP BY org_id HAVING sum(b) <> 0
    ON CONFLICT (org_id) DO UPDATE SET unique_bytes = u.unique_bytes + EXCLUDED.unique_bytes;
  END IF;
  RETURN NULL;
END $$;
--> statement-breakpoint
-- Creating the first trigger locks volumes against writers until this
-- migration commits, so the backfill below and the triggers see the same rows.
DROP TRIGGER IF EXISTS volume_org_usage_ins ON "volumes";
--> statement-breakpoint
CREATE TRIGGER volume_org_usage_ins AFTER INSERT ON "volumes"
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION volume_org_usage_apply();
--> statement-breakpoint
DROP TRIGGER IF EXISTS volume_org_usage_upd ON "volumes";
--> statement-breakpoint
CREATE TRIGGER volume_org_usage_upd AFTER UPDATE ON "volumes"
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION volume_org_usage_apply();
--> statement-breakpoint
DROP TRIGGER IF EXISTS volume_org_usage_del ON "volumes";
--> statement-breakpoint
CREATE TRIGGER volume_org_usage_del AFTER DELETE ON "volumes"
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION volume_org_usage_apply();
--> statement-breakpoint
INSERT INTO volume_org_usage (org_id, unique_bytes)
  SELECT org_id, sum(unique_bytes) FROM volumes
   WHERE driver = 'vold' AND deleted_at IS NULL AND mount_path IS DISTINCT FROM '/'
   GROUP BY org_id
ON CONFLICT (org_id) DO UPDATE SET unique_bytes = EXCLUDED.unique_bytes;
