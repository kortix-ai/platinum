-- Expand the existing host-local volume table into two explicit products.
-- Existing rows retain every local backing field and get deterministic labels.
ALTER TABLE "volumes" ADD COLUMN "name" text;
ALTER TABLE "volumes" ADD COLUMN "type" text NOT NULL DEFAULT 'local';
ALTER TABLE "volumes" ADD COLUMN "deletion_started_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN "deletion_completed_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN "deletion_error" text;

UPDATE "volumes"
SET "name" = 'local-' || "id"
WHERE "name" IS NULL;

ALTER TABLE "volumes" ALTER COLUMN "name" SET NOT NULL;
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
