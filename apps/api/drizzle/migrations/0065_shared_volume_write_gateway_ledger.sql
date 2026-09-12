-- Durable control-plane ledger for the host-local Shared Volume write gateway.
-- This migration is additive: gateway v1 remains disabled until every host and
-- control-plane gate is deliberately enabled after the rollout test suite.

-- Do not let index creation choose or obscure a winner if an older release
-- left multiple live RW attachment rows for the same Shared Volume. Migration
-- stops with a stable operator-facing error; detach/fence the legacy rows and
-- rerun rather than silently weakening the one-writer invariant.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "volume_attachments"
     WHERE "mode" = 'rw' AND "detached_at" IS NULL
       AND "state" IN ('pending', 'attached', 'detaching')
     GROUP BY "volume_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'shared_volume_rw_duplicate_live_attachments'
      USING ERRCODE = '55000',
            HINT = 'Query duplicate live RW volume_attachments, detach or fence every legacy duplicate, then rerun migrations.';
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS "volume_attachments_one_live_rw_per_volume_uq"
  ON "volume_attachments" ("volume_id")
  WHERE "mode" = 'rw' AND "detached_at" IS NULL
    AND "state" IN ('pending', 'attached', 'detaching');

ALTER TABLE "volume_attachments" ADD COLUMN IF NOT EXISTS "gateway_session_id" text;
ALTER TABLE "volume_attachments" ADD COLUMN IF NOT EXISTS "gateway_generation" bigint NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS "volume_attachments_gateway_session_uq"
  ON "volume_attachments" ("gateway_session_id") WHERE "gateway_session_id" IS NOT NULL;

ALTER TABLE "shared_volume_quota_reservations" ADD COLUMN IF NOT EXISTS "durable" boolean NOT NULL DEFAULT false;
ALTER TABLE "shared_volume_quota_reservations" ADD COLUMN IF NOT EXISTS "attachment_id" text;
ALTER TABLE "shared_volume_quota_reservations" ADD COLUMN IF NOT EXISTS "capability_generation" text;
ALTER TABLE "shared_volume_quota_reservations" ADD COLUMN IF NOT EXISTS "operation_key" text;
ALTER TABLE "shared_volume_quota_reservations" ADD COLUMN IF NOT EXISTS "state" text NOT NULL DEFAULT 'active';
ALTER TABLE "shared_volume_quota_reservations" ADD CONSTRAINT "shared_volume_quota_reservations_gateway_state_ck"
  CHECK ("state" IN ('active', 'committed', 'released', 'ambiguous'));
CREATE UNIQUE INDEX IF NOT EXISTS "shared_volume_quota_reservations_gateway_operation_uq"
  ON "shared_volume_quota_reservations" ("attachment_id", "capability_generation", "operation_key")
  WHERE "attachment_id" IS NOT NULL AND "operation_key" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "shared_volume_quota_reservations_gateway_live_idx"
  ON "shared_volume_quota_reservations" ("volume_id", "state") WHERE "durable";

CREATE OR REPLACE FUNCTION shared_volume_gateway_reservation_delete_fence()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.durable AND OLD.state IN ('active', 'ambiguous') THEN
    RAISE EXCEPTION 'cannot delete unresolved Shared Volume gateway reservation %', OLD.id USING ERRCODE = '55000';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS shared_volume_gateway_reservation_delete_fence ON "shared_volume_quota_reservations";
CREATE TRIGGER shared_volume_gateway_reservation_delete_fence BEFORE DELETE ON "shared_volume_quota_reservations"
  FOR EACH ROW EXECUTE FUNCTION shared_volume_gateway_reservation_delete_fence();

CREATE TABLE IF NOT EXISTS "shared_volume_rw_capabilities" (
  "id" text PRIMARY KEY NOT NULL,
  "host_id" text NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "attachment_id" text NOT NULL,
  "sandbox_id" text NOT NULL,
  "generation" text NOT NULL,
  "storage_config_fingerprint" text NOT NULL,
  "gateway_fingerprint" text NOT NULL,
  "object_hash_key_version" text NOT NULL,
  "state" text NOT NULL DEFAULT 'opening',
  "opened_at" timestamp with time zone NOT NULL DEFAULT now(),
  "closed_at" timestamp with time zone,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "shared_volume_rw_capabilities_state_ck" CHECK ("state" IN ('opening', 'open', 'closing', 'closed', 'revoked')),
  CONSTRAINT "shared_volume_rw_capabilities_generation_uq" UNIQUE ("attachment_id", "generation"),
  CONSTRAINT "shared_volume_rw_capabilities_storage_fp_ck" CHECK ("storage_config_fingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "shared_volume_rw_capabilities_gateway_fp_ck" CHECK ("gateway_fingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "shared_volume_rw_capabilities_object_hash_key_version_ck" CHECK ("object_hash_key_version" ~ '^[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX IF NOT EXISTS "shared_volume_rw_capabilities_one_open_volume_uq"
  ON "shared_volume_rw_capabilities" ("volume_id") WHERE "state" IN ('opening', 'open', 'closing');

CREATE TABLE IF NOT EXISTS "shared_volume_rw_operations" (
  "id" text PRIMARY KEY NOT NULL,
  "capability_id" text NOT NULL REFERENCES "shared_volume_rw_capabilities"("id") ON DELETE RESTRICT,
  "host_id" text NOT NULL,
  "org_id" text NOT NULL REFERENCES "bauth_organization"("id") ON DELETE RESTRICT,
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "attachment_id" text NOT NULL,
  "sandbox_id" text NOT NULL,
  "generation" text NOT NULL,
  "operation_key" text NOT NULL,
  "kind" text NOT NULL,
  "object_key" text NOT NULL,
  "upload_key" text,
  "state" text NOT NULL DEFAULT 'reserved',
  "reservation_id" text REFERENCES "shared_volume_quota_reservations"("id") ON DELETE RESTRICT,
  "requested_bytes" bigint NOT NULL DEFAULT 0,
  "requested_object_delta" integer NOT NULL DEFAULT 0,
  "actual_bytes_delta" bigint,
  "actual_object_delta" integer,
  "provider_request_id" text,
  -- CompleteMultipartUpload's selected manifest is durable idempotency
  -- evidence.  A retry cannot substitute a different ETag for the same
  -- operation key after the provider request has started.
  "completion_manifest" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  "resolved_at" timestamp with time zone,
  CONSTRAINT "shared_volume_rw_operations_kind_ck" CHECK ("kind" IN ('put', 'copy', 'delete', 'multipart_create', 'multipart_upload_part', 'multipart_complete', 'multipart_abort')),
  CONSTRAINT "shared_volume_rw_operations_state_ck" CHECK ("state" IN ('reserved', 'provider_inflight', 'committed', 'released', 'ambiguous')),
  CONSTRAINT "shared_volume_rw_operations_nonnegative_ck" CHECK ("requested_bytes" >= 0 AND "requested_object_delta" >= 0),
  CONSTRAINT "shared_volume_rw_operations_completion_manifest_ck"
    CHECK (("kind" = 'multipart_complete') = ("completion_manifest" IS NOT NULL)),
  CONSTRAINT "shared_volume_rw_operations_upload_key_ck"
    CHECK (("kind" IN ('multipart_create', 'multipart_upload_part', 'multipart_complete', 'multipart_abort')) = ("upload_key" IS NOT NULL)),
  CONSTRAINT "shared_volume_rw_operations_identity_uq" UNIQUE ("attachment_id", "generation", "operation_key")
);
CREATE INDEX IF NOT EXISTS "shared_volume_rw_operations_capability_state_idx" ON "shared_volume_rw_operations" ("capability_id", "state");

-- One authoritative target row prevents an ambiguous write from being hidden
-- by a later same-path write. The target is a keyed digest, never an object
-- name, and is scoped to the volume rather than a capability epoch.
CREATE TABLE IF NOT EXISTS "shared_volume_rw_targets" (
  "volume_id" text NOT NULL REFERENCES "volumes"("id") ON DELETE RESTRICT,
  "target_hash" text NOT NULL,
  "operation_id" text NOT NULL REFERENCES "shared_volume_rw_operations"("id") ON DELETE RESTRICT,
  "attachment_id" text NOT NULL,
  "generation" text NOT NULL,
  "state" text NOT NULL DEFAULT 'reserved',
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("volume_id", "target_hash"),
  CONSTRAINT "shared_volume_rw_targets_state_ck" CHECK ("state" IN ('reserved', 'provider_inflight', 'committed', 'released', 'ambiguous'))
);

CREATE TABLE IF NOT EXISTS "shared_volume_rw_multipart_uploads" (
  "capability_id" text NOT NULL REFERENCES "shared_volume_rw_capabilities"("id") ON DELETE RESTRICT,
  "upload_key" text NOT NULL,
  "target_hash" text NOT NULL,
  "old_size_bytes" bigint NOT NULL DEFAULT 0,
  "old_object_exists" boolean NOT NULL DEFAULT false,
  "state" text NOT NULL DEFAULT 'creating',
  "create_operation_id" text NOT NULL REFERENCES "shared_volume_rw_operations"("id") ON DELETE RESTRICT,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("capability_id", "upload_key"),
  CONSTRAINT "shared_volume_rw_multipart_uploads_state_ck" CHECK ("state" IN ('creating', 'open', 'completing', 'complete', 'aborting', 'aborted', 'ambiguous'))
);

CREATE TABLE IF NOT EXISTS "shared_volume_rw_multipart_parts" (
  "capability_id" text NOT NULL REFERENCES "shared_volume_rw_capabilities"("id") ON DELETE RESTRICT,
  "upload_key" text NOT NULL,
  "part_number" integer NOT NULL,
  "attempt" integer NOT NULL DEFAULT 1,
  "is_current" boolean NOT NULL DEFAULT false,
  "operation_id" text NOT NULL REFERENCES "shared_volume_rw_operations"("id") ON DELETE RESTRICT,
  "reservation_id" text REFERENCES "shared_volume_quota_reservations"("id") ON DELETE RESTRICT,
  "size_bytes" bigint NOT NULL,
  "state" text NOT NULL DEFAULT 'reserved',
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("capability_id", "upload_key", "part_number", "attempt"),
  CONSTRAINT "shared_volume_rw_multipart_parts_number_ck" CHECK ("part_number" BETWEEN 1 AND 10000),
  CONSTRAINT "shared_volume_rw_multipart_parts_state_ck" CHECK ("state" IN ('reserved', 'provider_inflight', 'complete', 'ambiguous', 'released'))
);
CREATE UNIQUE INDEX IF NOT EXISTS "shared_volume_rw_multipart_parts_current_uq" ON "shared_volume_rw_multipart_parts" ("capability_id", "upload_key", "part_number") WHERE "is_current";

ALTER TABLE "shared_volume_rate_events" DROP CONSTRAINT IF EXISTS "shared_volume_rate_events_action_ck";
ALTER TABLE "shared_volume_rate_events" ADD CONSTRAINT "shared_volume_rate_events_action_ck"
  CHECK ("action" IN ('volume_create', 'snapshot_create', 'gateway_mutation'));
