ALTER TABLE "juicefs_transport_closures" ADD COLUMN IF NOT EXISTS "supersede_commands" jsonb NOT NULL DEFAULT '{}';
ALTER TABLE "juicefs_transport_closures" ADD COLUMN IF NOT EXISTS "attempt_history" jsonb NOT NULL DEFAULT '[]';
ALTER TABLE "juicefs_transport_closures" DROP CONSTRAINT IF EXISTS "juicefs_transport_closures_state_ck";
ALTER TABLE "juicefs_transport_closures" ADD CONSTRAINT "juicefs_transport_closures_state_ck" CHECK ("state" IN ('proving','freezing','superseding','reproving','acknowledged','releasing','released','manual_required'));
--> statement-breakpoint
-- A closure aggregate may be retired only while it is still pre-ACK.  The
-- original trigger deliberately protects all captured authority, but its
-- broad proof rule also rejected the one `superseding -> proving` reset that
-- follows durable all-host retirement receipts.  Once acknowledged, this
-- transition is impossible (the epoch already owns the closure), so no
-- accepted evidence can be rewritten.
CREATE OR REPLACE FUNCTION juicefs_transport_closure_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF OLD.closure_proof_digest IS NOT NULL AND (NEW.proofs, NEW.closure_proof_digest) IS DISTINCT FROM (OLD.proofs, OLD.closure_proof_digest)
     AND NOT (OLD.state = 'superseding' AND NEW.state = 'proving' AND NEW.proofs = '{}'::jsonb AND NEW.closure_proof_digest IS NULL) THEN
    RAISE EXCEPTION 'JuiceFS transport closure proof is immutable once acknowledged' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
