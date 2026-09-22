-- Development-only supplementary closure for the historical all-empty
-- root-transport manifest.  This is evidence beside, never a rewrite of, the
-- incident row that recorded complete=false/count=0/empty digest.
CREATE TABLE "juicefs_transport_closures" (
  "id" text PRIMARY KEY,
  "namespace" text NOT NULL DEFAULT 'development',
  "incident_id" text NOT NULL,
  "source_host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE RESTRICT,
  "lease_id" text NOT NULL,
  "previous_root_generation" text NOT NULL,
  "root_generation" text NOT NULL,
  "agent_generation" text NOT NULL,
  "namespace_fingerprint" text NOT NULL,
  "filesystem_uuid" text NOT NULL,
  "fleet_digest" text NOT NULL,
  "closure_proof_digest" text,
  "enrolled_host_ids" jsonb NOT NULL,
  "proofs" jsonb NOT NULL DEFAULT '{}',
  "commands" jsonb NOT NULL DEFAULT '{}',
  "release_commands" jsonb NOT NULL DEFAULT '{}',
  "state" text NOT NULL DEFAULT 'proving',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  "completed_at" timestamptz,
  CONSTRAINT "juicefs_transport_closures_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_transport_closures_digest_ck" CHECK ("fleet_digest" ~ '^[0-9a-f]{64}$' AND "namespace_fingerprint" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_transport_closures_state_ck" CHECK ("state" IN ('proving','acknowledged','releasing','released','manual_required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX "juicefs_transport_closures_incident_uq" ON "juicefs_transport_closures" ("namespace","incident_id","source_host_id","lease_id");
--> statement-breakpoint
CREATE FUNCTION juicefs_transport_closure_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.namespace, NEW.incident_id, NEW.source_host_id, NEW.lease_id,
      NEW.previous_root_generation, NEW.root_generation, NEW.agent_generation,
      NEW.namespace_fingerprint, NEW.filesystem_uuid, NEW.fleet_digest, NEW.enrolled_host_ids, NEW.created_at)
       IS DISTINCT FROM
     (OLD.id, OLD.namespace, OLD.incident_id, OLD.source_host_id, OLD.lease_id,
      OLD.previous_root_generation, OLD.root_generation, OLD.agent_generation,
      OLD.namespace_fingerprint, OLD.filesystem_uuid, OLD.fleet_digest, OLD.enrolled_host_ids, OLD.created_at) THEN
    RAISE EXCEPTION 'JuiceFS transport closure authority is immutable' USING ERRCODE = '23514';
  END IF;
  IF OLD.closure_proof_digest IS NOT NULL AND (NEW.proofs, NEW.closure_proof_digest) IS DISTINCT FROM (OLD.proofs, OLD.closure_proof_digest) THEN
    RAISE EXCEPTION 'JuiceFS transport closure proof is immutable once acknowledged' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER juicefs_transport_closure_immutable BEFORE UPDATE ON "juicefs_transport_closures"
  FOR EACH ROW EXECUTE FUNCTION juicefs_transport_closure_immutable();
--> statement-breakpoint
ALTER TABLE "juicefs_filesystem_recovery_epochs" ADD COLUMN "transport_closure_id" text REFERENCES "juicefs_transport_closures"("id") ON DELETE RESTRICT;
ALTER TABLE "juicefs_filesystem_recovery_epochs" ADD COLUMN "transport_closure_fleet_digest" text;
ALTER TABLE "juicefs_filesystem_recovery_epochs" ADD COLUMN "transport_closure_proof_digest" text;
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_v" integer NOT NULL DEFAULT 0;
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_boot_id" text;
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_agent_id" text;
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_root_host_id" text;
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_previous_root_generation" text;
ALTER TABLE "hosts" ADD COLUMN "juicefs_transport_closure_root_generation" text;
