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

-- Preserve the currently attached Local Volume projection as first-class
-- attachment history.  The row_number fallback makes a previously-invalid
-- same-sandbox/same-path collision observable without aborting the expand
-- migration: the oldest attachment remains active; later conflicts are
-- terminal evidence and the legacy volumes row remains untouched.
WITH legacy AS (
  SELECT v.*,
         row_number() OVER (
           PARTITION BY v.attached_to, COALESCE(v.mount_path, '/mnt/data')
           ORDER BY COALESCE(v.attached_at, v.created_at), v.id
         ) AS mount_rank
    FROM "volumes" v
   WHERE v.type = 'local'
     AND v.attached_to IS NOT NULL
     AND v.deleted_at IS NULL
)
INSERT INTO "volume_attachments" (
  id, volume_id, sandbox_id, host_id, mount_path, subpath, mode, state,
  error, created_at, attached_at, detached_at, updated_at
)
SELECT 'vatt_legacy_' || md5(id || ':' || attached_to || ':' || COALESCE(mount_path, '/mnt/data')),
       id, attached_to, host_id, COALESCE(mount_path, '/mnt/data'), '', 'rw',
       CASE WHEN mount_rank = 1 THEN 'attached' ELSE 'failed' END,
       CASE WHEN mount_rank = 1 THEN NULL ELSE 'legacy mount-path collision detected during migration' END,
       COALESCE(attached_at, created_at),
       CASE WHEN mount_rank = 1 THEN COALESCE(attached_at, created_at) ELSE NULL END,
       CASE WHEN mount_rank = 1 THEN NULL ELSE now() END,
       now()
  FROM legacy;

CREATE UNIQUE INDEX "volume_attachments_active_volume_sandbox_mount_uq"
  ON "volume_attachments" ("volume_id", "sandbox_id", "mount_path")
  WHERE "detached_at" IS NULL;
CREATE UNIQUE INDEX "volume_attachments_active_sandbox_mount_uq"
  ON "volume_attachments" ("sandbox_id", "mount_path")
  WHERE "detached_at" IS NULL;
CREATE INDEX "volume_attachments_volume_state_idx" ON "volume_attachments" ("volume_id", "state");
CREATE INDEX "volume_attachments_sandbox_state_idx" ON "volume_attachments" ("sandbox_id", "state");
