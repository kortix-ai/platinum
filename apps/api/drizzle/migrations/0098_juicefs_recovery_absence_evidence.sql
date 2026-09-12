CREATE FUNCTION juicefs_recovery_evidence_diagnostics_valid(value jsonb) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(value) = 'array' AND jsonb_array_length(value) <= 32
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(value) AS item WHERE jsonb_typeof(item) <> 'string' OR octet_length(item #>> '{}') > 128)
$$;
CREATE FUNCTION juicefs_recovery_evidence_hash_list_valid(value jsonb, prefix text) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(value) = 'array' AND jsonb_array_length(value) <= 1024
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(value) AS item WHERE jsonb_typeof(item) <> 'string' OR item #>> '{}' !~ ('^' || prefix || ':[0-9a-f]{64}$'))
$$;

CREATE TABLE "juicefs_filesystem_recovery_evidence_attempts" (
  "id" text PRIMARY KEY NOT NULL,
  "namespace" text NOT NULL DEFAULT 'development',
  "round_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_rounds"("id") ON DELETE RESTRICT,
  "host_id" text NOT NULL REFERENCES "hosts"("id") ON DELETE RESTRICT,
  "participant_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_participants"("id") ON DELETE RESTRICT,
  "maintenance_member_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_maintenance_members"("id") ON DELETE RESTRICT,
  "command_id" text NOT NULL UNIQUE REFERENCES "host_commands"("id") ON DELETE RESTRICT,
  "operation_id" text NOT NULL, "attempt" text NOT NULL,
  "command_op" text NOT NULL DEFAULT 'volume.juicefs_recovery_absence', "action" text NOT NULL DEFAULT 'prove',
  "expected_request" jsonb NOT NULL, "request_hash" text NOT NULL,
  "obligation_snapshot" jsonb NOT NULL, "obligation_snapshot_hash" text NOT NULL,
  "first_disposition" text, "first_response_hash" text, "first_submission_id" text,
  "completed_at" timestamp with time zone, "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_recovery_evidence_attempts_namespace_ck" CHECK ("namespace" = 'development'),
  CONSTRAINT "juicefs_recovery_evidence_attempts_hash_ck" CHECK ("request_hash" ~ '^[0-9a-f]{64}$' AND "obligation_snapshot_hash" ~ '^[0-9a-f]{64}$'),
  CONSTRAINT "juicefs_recovery_evidence_attempts_shape_ck" CHECK (jsonb_typeof("expected_request") = 'object' AND jsonb_typeof("obligation_snapshot") = 'object' AND octet_length("expected_request"::text) <= 16384 AND octet_length("obligation_snapshot"::text) <= 2097152),
  CONSTRAINT "juicefs_recovery_evidence_attempts_command_ck" CHECK ("command_op" = 'volume.juicefs_recovery_absence' AND "action" = 'prove'),
  CONSTRAINT "juicefs_recovery_evidence_attempts_disposition_ck" CHECK (("first_disposition" IS NULL AND "first_response_hash" IS NULL AND "first_submission_id" IS NULL AND "completed_at" IS NULL) OR ("first_disposition" IS NOT NULL AND "first_response_hash" IS NOT NULL AND "first_disposition" IN ('accepted','rejected') AND "first_response_hash" ~ '^[0-9a-f]{64}$' AND "first_submission_id" IS NOT NULL AND "completed_at" IS NOT NULL))
);
CREATE UNIQUE INDEX "juicefs_recovery_evidence_attempt_identity_uq" ON "juicefs_filesystem_recovery_evidence_attempts" ("round_id","host_id","operation_id","attempt");

CREATE TABLE "juicefs_filesystem_recovery_evidence_submissions" (
  "id" text PRIMARY KEY NOT NULL, "attempt_id" text NOT NULL REFERENCES "juicefs_filesystem_recovery_evidence_attempts"("id") ON DELETE RESTRICT,
  "ordinal" integer NOT NULL, "response_hash" text NOT NULL, "parser_response_hash" text,
  "completion_status" text NOT NULL, "outcome" text NOT NULL, "is_first" boolean NOT NULL,
  "claimed_inventory_digest" text, "claimed_per_host_proof_digest" text, "computed_inventory_digest" text, "computed_per_host_proof_digest" text,
  "envelope_valid" boolean NOT NULL, "semantic_accepted" boolean NOT NULL, "complete_recovery_coverage" boolean NOT NULL DEFAULT false,
  "safe_evidence" jsonb, "diagnostics" jsonb NOT NULL DEFAULT '[]'::jsonb, "missing" jsonb NOT NULL DEFAULT '[]'::jsonb, "conflicts" jsonb NOT NULL DEFAULT '[]'::jsonb, "unsupported" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "received_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "juicefs_recovery_evidence_submissions_ordinal_ck" CHECK ("ordinal" BETWEEN 1 AND 8),
  CONSTRAINT "juicefs_recovery_evidence_submissions_hash_ck" CHECK ("response_hash" ~ '^[0-9a-f]{64}$' AND ("parser_response_hash" IS NULL OR "parser_response_hash" ~ '^[0-9a-f]{64}$') AND ("claimed_inventory_digest" IS NULL OR "claimed_inventory_digest" ~ '^[0-9a-f]{64}$') AND ("claimed_per_host_proof_digest" IS NULL OR "claimed_per_host_proof_digest" ~ '^[0-9a-f]{64}$') AND ("computed_inventory_digest" IS NULL OR "computed_inventory_digest" ~ '^[0-9a-f]{64}$') AND ("computed_per_host_proof_digest" IS NULL OR "computed_per_host_proof_digest" ~ '^[0-9a-f]{64}$')),
  CONSTRAINT "juicefs_recovery_evidence_submissions_state_ck" CHECK ("completion_status" IN ('done','failed','retryable') AND "outcome" IN ('accepted','rejected') AND "complete_recovery_coverage" = false AND ("is_first" = ("ordinal" = 1)) AND ("outcome" <> 'accepted' OR ("is_first" AND "completion_status" = 'done' AND "envelope_valid" AND "semantic_accepted" AND "parser_response_hash" IS NOT NULL AND "safe_evidence" IS NOT NULL))),
  CONSTRAINT "juicefs_recovery_evidence_submissions_shape_ck" CHECK (juicefs_recovery_evidence_diagnostics_valid("diagnostics") AND juicefs_recovery_evidence_hash_list_valid("missing", 'missing') AND juicefs_recovery_evidence_hash_list_valid("conflicts", 'conflict') AND juicefs_recovery_evidence_hash_list_valid("unsupported", 'unsupported') AND ("safe_evidence" IS NULL OR (jsonb_typeof("safe_evidence") = 'object' AND octet_length("safe_evidence"::text) <= 2097152)))
);
CREATE UNIQUE INDEX "juicefs_recovery_evidence_submission_hash_uq" ON "juicefs_filesystem_recovery_evidence_submissions" ("attempt_id","response_hash");
CREATE UNIQUE INDEX "juicefs_recovery_evidence_submission_ordinal_uq" ON "juicefs_filesystem_recovery_evidence_submissions" ("attempt_id","ordinal");
CREATE UNIQUE INDEX "juicefs_recovery_evidence_submission_first_uq" ON "juicefs_filesystem_recovery_evidence_submissions" ("attempt_id") WHERE "is_first";
CREATE UNIQUE INDEX "juicefs_recovery_evidence_submission_accepted_uq" ON "juicefs_filesystem_recovery_evidence_submissions" ("attempt_id") WHERE "outcome" = 'accepted';
ALTER TABLE "juicefs_filesystem_recovery_evidence_attempts" ADD CONSTRAINT "juicefs_recovery_evidence_attempts_first_submission_fk" FOREIGN KEY ("first_submission_id") REFERENCES "juicefs_filesystem_recovery_evidence_submissions"("id") DEFERRABLE INITIALLY DEFERRED;

CREATE FUNCTION juicefs_recovery_evidence_attempt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.id IS DISTINCT FROM NEW.id OR OLD.namespace IS DISTINCT FROM NEW.namespace OR OLD.round_id IS DISTINCT FROM NEW.round_id OR OLD.host_id IS DISTINCT FROM NEW.host_id OR OLD.participant_id IS DISTINCT FROM NEW.participant_id OR OLD.maintenance_member_id IS DISTINCT FROM NEW.maintenance_member_id OR OLD.command_id IS DISTINCT FROM NEW.command_id OR OLD.operation_id IS DISTINCT FROM NEW.operation_id OR OLD.attempt IS DISTINCT FROM NEW.attempt OR OLD.command_op IS DISTINCT FROM NEW.command_op OR OLD.action IS DISTINCT FROM NEW.action OR OLD.expected_request IS DISTINCT FROM NEW.expected_request OR OLD.request_hash IS DISTINCT FROM NEW.request_hash OR OLD.obligation_snapshot IS DISTINCT FROM NEW.obligation_snapshot OR OLD.obligation_snapshot_hash IS DISTINCT FROM NEW.obligation_snapshot_hash OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN RAISE EXCEPTION 'immutable recovery evidence attempt'; END IF;
  IF OLD.first_disposition IS NOT NULL AND (OLD.first_disposition IS DISTINCT FROM NEW.first_disposition OR OLD.first_response_hash IS DISTINCT FROM NEW.first_response_hash OR OLD.first_submission_id IS DISTINCT FROM NEW.first_submission_id OR OLD.completed_at IS DISTINCT FROM NEW.completed_at) THEN RAISE EXCEPTION 'frozen recovery evidence disposition'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER juicefs_recovery_evidence_attempt_immutable_trg BEFORE UPDATE ON juicefs_filesystem_recovery_evidence_attempts FOR EACH ROW EXECUTE FUNCTION juicefs_recovery_evidence_attempt_immutable();

CREATE FUNCTION juicefs_recovery_evidence_attempt_first_submission_matches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE submission record;
BEGIN
  IF NEW.first_disposition IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO submission FROM juicefs_filesystem_recovery_evidence_submissions WHERE id = NEW.first_submission_id;
  IF NOT FOUND OR submission.attempt_id IS DISTINCT FROM NEW.id OR submission.ordinal <> 1 OR NOT submission.is_first OR submission.response_hash IS DISTINCT FROM NEW.first_response_hash OR submission.outcome IS DISTINCT FROM NEW.first_disposition THEN RAISE EXCEPTION 'recovery evidence first submission does not match attempt'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER juicefs_recovery_evidence_attempt_first_submission_trg AFTER INSERT OR UPDATE OF first_disposition, first_response_hash, first_submission_id, completed_at ON juicefs_filesystem_recovery_evidence_attempts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION juicefs_recovery_evidence_attempt_first_submission_matches();

CREATE FUNCTION juicefs_recovery_evidence_submission_first_attempt_matches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt record;
BEGIN
  IF NEW.is_first IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT * INTO attempt FROM juicefs_filesystem_recovery_evidence_attempts WHERE id = NEW.attempt_id;
  IF NOT FOUND OR attempt.first_disposition IS NULL OR attempt.first_disposition IS DISTINCT FROM NEW.outcome OR attempt.first_response_hash IS DISTINCT FROM NEW.response_hash OR attempt.first_submission_id IS DISTINCT FROM NEW.id OR attempt.completed_at IS NULL THEN RAISE EXCEPTION 'recovery evidence first attempt does not match submission'; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER juicefs_recovery_evidence_submission_first_attempt_trg AFTER INSERT OR UPDATE OF attempt_id, ordinal, response_hash, outcome, is_first ON "juicefs_filesystem_recovery_evidence_submissions" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION juicefs_recovery_evidence_submission_first_attempt_matches();

CREATE FUNCTION juicefs_recovery_evidence_submission_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'immutable recovery evidence submission'; END $$;
CREATE TRIGGER juicefs_recovery_evidence_submission_immutable_trg BEFORE UPDATE OR DELETE ON "juicefs_filesystem_recovery_evidence_submissions" FOR EACH ROW EXECUTE FUNCTION juicefs_recovery_evidence_submission_immutable();
