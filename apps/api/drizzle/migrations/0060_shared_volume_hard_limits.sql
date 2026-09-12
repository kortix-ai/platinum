-- Transaction-safe Shared Volume quota reservations and rate windows.
-- The tables are additive so migrate-before-deploy and rollback remain safe.
CREATE TABLE IF NOT EXISTS "shared_volume_quota_reservations" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE cascade,
  "volume_id" text REFERENCES "volumes"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "bytes" bigint NOT NULL,
  "volume_bytes" bigint DEFAULT 0 NOT NULL,
  "object_count" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "shared_volume_quota_reservations_nonnegative_ck" CHECK ("bytes" >= 0 AND "volume_bytes" >= 0 AND "object_count" >= 0)
);

-- Keep this additive even for development databases that exercised an
-- earlier draft of this migration before volume-final-growth accounting was
-- added.
ALTER TABLE "shared_volume_quota_reservations"
  ADD COLUMN IF NOT EXISTS "volume_bytes" bigint DEFAULT 0 NOT NULL;
ALTER TABLE "shared_volume_quota_reservations"
  DROP CONSTRAINT IF EXISTS "shared_volume_quota_reservations_nonnegative_ck";
ALTER TABLE "shared_volume_quota_reservations"
  ADD CONSTRAINT "shared_volume_quota_reservations_nonnegative_ck"
  CHECK ("bytes" >= 0 AND "volume_bytes" >= 0 AND "object_count" >= 0);

CREATE INDEX IF NOT EXISTS "shared_volume_quota_reservations_org_expiry_idx"
  ON "shared_volume_quota_reservations" ("org_id", "expires_at");

CREATE TABLE IF NOT EXISTS "shared_volume_rate_events" (
  "id" text PRIMARY KEY NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE cascade,
  "action" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "shared_volume_rate_events_action_ck" CHECK ("action" in ('volume_create', 'snapshot_create'))
);

CREATE INDEX IF NOT EXISTS "shared_volume_rate_events_org_action_time_idx"
  ON "shared_volume_rate_events" ("org_id", "action", "created_at" DESC);

CREATE TABLE IF NOT EXISTS "shared_volume_usage_reconciliation" (
  "org_id" text PRIMARY KEY NOT NULL REFERENCES "bauth_organization"("id") ON DELETE cascade,
  "accounted_bytes" bigint DEFAULT 0 NOT NULL,
  "actual_bytes" bigint DEFAULT 0 NOT NULL,
  "drift_bytes" bigint DEFAULT 0 NOT NULL,
  "checked_at" timestamp with time zone DEFAULT now() NOT NULL,
  "error" text
);

-- Snapshot quota is physical: immutable data plus its manifest. Existing
-- snapshots predate manifest accounting, so size_bytes is the conservative
-- compatible backfill until reconciliation observes provider bytes.
ALTER TABLE "volume_snapshots"
  ADD COLUMN IF NOT EXISTS "physical_bytes" bigint DEFAULT 0 NOT NULL;
UPDATE "volume_snapshots"
   SET "physical_bytes" = "size_bytes"
 WHERE "physical_bytes" = 0 AND "size_bytes" > 0;
