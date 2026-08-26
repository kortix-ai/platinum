-- Transaction-safe Local Volume quota reservations, creation/snapshot rate
-- windows, and the host data-disk telemetry admission needs.
--
-- Expand-only. Every object here is additive and every column is nullable or
-- defaulted, so a control plane that predates this migration keeps serving
-- while it is applied and a rollback strands nothing.

-- A Local Volume's declared size is scheduling authority over ONE host's data
-- disk. The row is written inside the same transaction that inserts the
-- pending volume, so two control-plane replicas racing for the last slot on a
-- host cannot both win it: the org advisory lock serialises the org-level caps
-- and the host advisory lock serialises the physical-capacity decision.
CREATE TABLE IF NOT EXISTS "local_volume_quota_reservations" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE cascade,
  "volume_id" text REFERENCES "volumes"("id") ON DELETE cascade,
  "host_id" text REFERENCES "hosts"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "size_gb" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "local_volume_quota_reservations_size_ck" CHECK ("size_gb" >= 0),
  CONSTRAINT "local_volume_quota_reservations_kind_ck" CHECK ("kind" IN ('create', 'snapshot'))
);

CREATE INDEX IF NOT EXISTS "local_volume_quota_reservations_org_expiry_idx"
  ON "local_volume_quota_reservations" ("org_id", "expires_at");
CREATE INDEX IF NOT EXISTS "local_volume_quota_reservations_host_expiry_idx"
  ON "local_volume_quota_reservations" ("host_id", "expires_at");
-- One live reservation per volume. A retry that re-enters admission for the
-- same volume id must replace its reservation, never stack a second one.
CREATE UNIQUE INDEX IF NOT EXISTS "local_volume_quota_reservations_volume_uq"
  ON "local_volume_quota_reservations" ("volume_id")
  WHERE "volume_id" IS NOT NULL;

CREATE TABLE IF NOT EXISTS "local_volume_rate_events" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE cascade,
  -- Attribution for the per-user rate window. Nullable: an ADMIN_TOKEN or a
  -- machine credential has no user, and must still be rate limited per org.
  "user_id" text,
  "action" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "local_volume_rate_events_action_ck" CHECK ("action" IN ('volume_create', 'snapshot_create'))
);

CREATE INDEX IF NOT EXISTS "local_volume_rate_events_org_action_time_idx"
  ON "local_volume_rate_events" ("org_id", "action", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "local_volume_rate_events_user_action_time_idx"
  ON "local_volume_rate_events" ("user_id", "action", "created_at" DESC)
  WHERE "user_id" IS NOT NULL;

-- Host data-disk telemetry.
--
-- hosts.disk_allocated_gb is control-plane accounting of what the SCHEDULER
-- handed out; it says nothing about what the filesystem actually looks like
-- after template materialization, CAS chunks, snapshots and guest writes.
-- Local Volume admission needs the real number, so the agent now reports the
-- data-disk free/total on every heartbeat. Nullable on purpose: a host running
-- an older agent reports nothing, and admission FAILS CLOSED for that host
-- rather than assuming capacity it cannot see.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "data_disk_free_gb" integer;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "data_disk_total_gb" integer;
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "data_disk_reported_at" timestamp with time zone;
-- Bytes Local Volume backing files ACTUALLY occupy (st_blocks, not apparent
-- size). Observed free space already reflects these, so admission reserves
-- only the declared-but-unwritten remainder rather than charging the written
-- part twice.
ALTER TABLE "hosts" ADD COLUMN IF NOT EXISTS "local_volume_allocated_gb" integer;

-- Local Volume snapshots reserve a second full-size allocation on the same
-- host until they are deleted. Without a host binding the reaper cannot
-- release that reservation, and admission cannot count it.
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "host_id" text REFERENCES "hosts"("id") ON DELETE set null;
ALTER TABLE "volume_snapshots" ADD COLUMN IF NOT EXISTS "size_gb" integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS "volume_snapshots_host_live_idx"
  ON "volume_snapshots" ("host_id")
  WHERE "deleted_at" IS NULL AND "host_id" IS NOT NULL;

-- Backfill the host binding and declared size for Local snapshots that already
-- exist, so the first admission after this migration accounts for them.
UPDATE "volume_snapshots" s
   SET "host_id" = v."host_id",
       "size_gb" = COALESCE(v."size_gb", 0)
  FROM "volumes" v
 WHERE s."volume_id" = v."id"
   AND s."type" = 'local'
   AND s."host_id" IS NULL;
