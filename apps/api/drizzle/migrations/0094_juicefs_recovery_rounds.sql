CREATE TABLE "juicefs_filesystem_recovery_rounds" (
  "id" text PRIMARY KEY NOT NULL,
  "namespace" text NOT NULL DEFAULT 'development',
  "global_incident_id" text NOT NULL,
  "recovery_lease_id" text NOT NULL,
  "round_number" integer NOT NULL,
  "state" text NOT NULL,
  "enrolled_fleet_digest" text NOT NULL,
  "participant_set_digest" text NOT NULL,
  "obligation_set_digest" text NOT NULL,
  "sealed_at" timestamp with time zone NOT NULL DEFAULT now(),
  "work_issued_at" timestamp with time zone,
  "invalidated_at" timestamp with time zone,
  "invalidation_reason" text,
  CONSTRAINT "juicefs_filesystem_recovery_rounds_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_filesystem_recovery_rounds_state_ck" CHECK (("state" = 'sealed' AND "invalidated_at" IS NULL AND "invalidation_reason" IS NULL) OR ("state" = 'invalidated' AND "invalidated_at" IS NOT NULL AND "invalidation_reason" IN ('late_observation','immutable_set_changed','fleet_changed'))),
  CONSTRAINT "juicefs_filesystem_recovery_rounds_digest_ck" CHECK ("enrolled_fleet_digest" ~ '^[0-9a-f]{64}$' AND "participant_set_digest" ~ '^[0-9a-f]{64}$' AND "obligation_set_digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_filesystem_recovery_rounds_uq" UNIQUE ("namespace", "global_incident_id", "recovery_lease_id", "round_number")
);
CREATE UNIQUE INDEX "juicefs_filesystem_recovery_rounds_active_uq" ON "juicefs_filesystem_recovery_rounds" ("namespace", "global_incident_id", "recovery_lease_id") WHERE "state" = 'sealed';

CREATE TABLE "juicefs_filesystem_recovery_round_observations" (
  "id" text PRIMARY KEY NOT NULL,
  "round_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_rounds"("id") ON DELETE RESTRICT,
  "host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE RESTRICT,
  "observation_digest" text NOT NULL,
  "observed_at" timestamp with time zone NOT NULL,
  "incident" jsonb,
  CONSTRAINT "juicefs_filesystem_recovery_round_observations_digest_ck" CHECK ("observation_digest" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_filesystem_recovery_round_observations_round_host_uq" UNIQUE ("round_id", "host_id")
);
