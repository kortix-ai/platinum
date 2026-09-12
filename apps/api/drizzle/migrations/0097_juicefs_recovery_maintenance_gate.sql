CREATE TABLE "juicefs_filesystem_recovery_maintenance_members" (
  "id" text PRIMARY KEY NOT NULL,
  "round_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_rounds"("id") ON DELETE RESTRICT,
  "host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE RESTRICT,
  "state" text NOT NULL DEFAULT 'active',
  "admitted_at" timestamp with time zone NOT NULL DEFAULT now(),
  "released_at" timestamp with time zone,
  CONSTRAINT "juicefs_filesystem_recovery_maintenance_members_state_ck"
    CHECK (("state" = 'active' AND "released_at" IS NULL) OR ("state" = 'released' AND "released_at" IS NOT NULL)),
  CONSTRAINT "juicefs_filesystem_recovery_maintenance_members_round_host_uq" UNIQUE ("round_id", "host_id")
);
CREATE UNIQUE INDEX "juicefs_filesystem_recovery_maintenance_members_active_host_uq"
  ON "juicefs_filesystem_recovery_maintenance_members" ("host_id") WHERE "state" = 'active';
CREATE INDEX "juicefs_filesystem_recovery_maintenance_members_active_round_idx"
  ON "juicefs_filesystem_recovery_maintenance_members" ("round_id") WHERE "state" = 'active';
