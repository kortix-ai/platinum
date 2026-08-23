-- Expand the existing host-local volume table into two explicit products.
-- Existing rows retain every local backing field and get deterministic labels.
--
-- This is deliberately an EXPAND migration.  The currently serving control
-- plane can still insert a local volume without a `name` while this migration
-- is being applied (or if we roll the binary back).  A plain nullable column
-- followed by SET NOT NULL made that old writer turn every create into a 500.
-- Keep a database-side legacy fallback until all deployed writers send names.
ALTER TABLE "volumes" ADD COLUMN "name" text;

CREATE OR REPLACE FUNCTION volume_legacy_name_default()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  -- The sentinel is the column default below.  New API callers validate a
  -- real name; only a legacy writer can arrive without one.
  IF NEW.name IS NULL OR NEW.name = '__legacy_volume_name__' THEN
    NEW.name := 'local-' || NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER volumes_legacy_name_default
  BEFORE INSERT ON "volumes"
  FOR EACH ROW EXECUTE FUNCTION volume_legacy_name_default();

ALTER TABLE "volumes" ADD COLUMN "type" text NOT NULL DEFAULT 'local';
ALTER TABLE "volumes" ADD COLUMN "deletion_started_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN "deletion_completed_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN "deletion_error" text;

UPDATE "volumes"
SET "name" = 'local-' || "id"
WHERE "name" IS NULL;

-- The trigger turns this into local-<id> for legacy inserts.  Keeping an
-- explicit default means an older binary keeps working through a rollback.
ALTER TABLE "volumes" ALTER COLUMN "name" SET DEFAULT '__legacy_volume_name__';
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_type_ck" CHECK ("type" IN ('local', 'shared'));
CREATE UNIQUE INDEX "volumes_org_live_name_ci_uq"
  ON "volumes" ("org_id", lower("name"))
  WHERE "deleted_at" IS NULL;

CREATE TABLE "volume_attachments" (
  "id" text PRIMARY KEY NOT NULL,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE cascade,
  "sandbox_id" text NOT NULL REFERENCES "sandboxes"("id") ON DELETE cascade,
  "host_id" text REFERENCES "hosts"("id") ON DELETE set null,
  "mount_path" text NOT NULL,
  "subpath" text NOT NULL DEFAULT '',
  "mode" text NOT NULL DEFAULT 'rw',
  "state" text NOT NULL DEFAULT 'pending',
  "error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "attached_at" timestamp with time zone,
  "detached_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "volume_attachments_mode_ck" CHECK ("mode" IN ('rw', 'ro')),
  CONSTRAINT "volume_attachments_state_ck" CHECK ("state" IN ('pending', 'attached', 'detaching', 'detached', 'failed'))
);

CREATE UNIQUE INDEX "volume_attachments_active_volume_sandbox_mount_uq"
  ON "volume_attachments" ("volume_id", "sandbox_id", "mount_path")
  WHERE "detached_at" IS NULL;
CREATE UNIQUE INDEX "volume_attachments_active_sandbox_mount_uq"
  ON "volume_attachments" ("sandbox_id", "mount_path")
  WHERE "detached_at" IS NULL;
CREATE INDEX "volume_attachments_volume_state_idx" ON "volume_attachments" ("volume_id", "state");
CREATE INDEX "volume_attachments_sandbox_state_idx" ON "volume_attachments" ("sandbox_id", "state");
