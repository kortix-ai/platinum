CREATE TABLE juicefs_recovery_handoffs (
  id text PRIMARY KEY,
  org_id text NOT NULL REFERENCES bauth_organization(id) ON DELETE RESTRICT,
  volume_id text NOT NULL REFERENCES volumes(id) ON DELETE RESTRICT,
  previous_operation_id text NOT NULL REFERENCES juicefs_volume_operations(id) ON DELETE RESTRICT,
  next_lease_id text NOT NULL,
  identity jsonb NOT NULL,
  drain_proofs jsonb,
  attachment_manifest_digest text,
  commands jsonb NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'draining',
  successor_operation_id text REFERENCES juicefs_volume_operations(id) ON DELETE RESTRICT,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  CONSTRAINT juicefs_recovery_handoffs_state_ck CHECK (state IN ('draining','retiring','adopted','manual_required')),
  CONSTRAINT juicefs_recovery_handoffs_proof_ck CHECK (
    (drain_proofs IS NULL AND attachment_manifest_digest IS NULL) OR
    (jsonb_typeof(drain_proofs) = 'array' AND attachment_manifest_digest ~ '^[0-9a-f]{64}$')),
  CONSTRAINT juicefs_recovery_handoffs_adopted_ck CHECK (state <> 'adopted' OR
    (successor_operation_id IS NOT NULL AND completed_at IS NOT NULL AND drain_proofs IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX juicefs_recovery_handoffs_previous_uq ON juicefs_recovery_handoffs(previous_operation_id);
--> statement-breakpoint
CREATE INDEX juicefs_recovery_handoffs_reconcile_idx ON juicefs_recovery_handoffs(state, updated_at);
--> statement-breakpoint
CREATE FUNCTION juicefs_recovery_handoff_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.org_id, NEW.volume_id, NEW.previous_operation_id, NEW.next_lease_id, NEW.identity, NEW.created_at)
       IS DISTINCT FROM
     (OLD.id, OLD.org_id, OLD.volume_id, OLD.previous_operation_id, OLD.next_lease_id, OLD.identity, OLD.created_at)
     OR (OLD.drain_proofs IS NOT NULL AND (NEW.drain_proofs, NEW.attachment_manifest_digest)
       IS DISTINCT FROM (OLD.drain_proofs, OLD.attachment_manifest_digest))
     OR (OLD.state = 'adopted' AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'JuiceFS recovery handoff authority is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER juicefs_recovery_handoff_immutable BEFORE UPDATE ON juicefs_recovery_handoffs
  FOR EACH ROW EXECUTE FUNCTION juicefs_recovery_handoff_immutable();
