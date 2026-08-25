-- Shared Volume snapshot generations and deliberately observable accounting.
-- This is additive: older control planes ignore all new columns and continue
-- to create host-local volumes safely during a rolling deployment.
ALTER TABLE "volumes" ADD COLUMN "usage_bytes" bigint NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN "object_count" integer NOT NULL DEFAULT 0;
ALTER TABLE "volumes" ADD COLUMN "usage_updated_at" timestamp with time zone;
ALTER TABLE "volumes" ADD COLUMN "snapshotting_at" timestamp with time zone;

CREATE TABLE "volume_snapshots" (
  "id" text PRIMARY KEY NOT NULL,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE cascade,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id"),
  "type" text NOT NULL,
  "state" text NOT NULL DEFAULT 'creating',
  "manifest_key" text,
  "object_count" integer NOT NULL DEFAULT 0,
  "size_bytes" bigint NOT NULL DEFAULT 0,
  "error" text,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "completed_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  CONSTRAINT "volume_snapshots_state_ck" CHECK ("state" IN ('creating', 'ready', 'failed', 'deleted')),
  CONSTRAINT "volume_snapshots_type_ck" CHECK ("type" IN ('local', 'shared'))
);
CREATE INDEX "volume_snapshots_volume_created_idx"
  ON "volume_snapshots" ("volume_id", "created_at" DESC);

-- Direct file mutations use short database admissions, not a transaction held
-- open across S3 I/O. A lease is refreshed while the request is alive and
-- expires after a control-plane crash so snapshots cannot wedge forever.
CREATE TABLE "volume_write_leases" (
  "id" text PRIMARY KEY NOT NULL,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE cascade,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now()
);
CREATE INDEX "volume_write_leases_volume_expires_idx"
  ON "volume_write_leases" ("volume_id", "expires_at");
