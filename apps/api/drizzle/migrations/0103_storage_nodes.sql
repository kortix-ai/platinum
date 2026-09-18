CREATE TABLE IF NOT EXISTS "storage_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"region" text NOT NULL,
	"zone" text,
	"endpoint" text NOT NULL,
	"state" text DEFAULT 'registering' NOT NULL,
	"capacity_bytes" bigint NOT NULL,
	"reserved_bytes" bigint DEFAULT 0 NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 100 NOT NULL,
	"service_kind" text NOT NULL,
	"service_version" text,
	"agent_version" text,
	"last_heartbeat" timestamp with time zone,
	"failure_domain" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_nodes_capacity_range_ck" CHECK ("storage_nodes"."capacity_bytes" between 1 and 1000000000000000),
	CONSTRAINT "storage_nodes_used_nonnegative_ck" CHECK ("storage_nodes"."used_bytes" >= 0),
	CONSTRAINT "storage_nodes_reserved_nonnegative_ck" CHECK ("storage_nodes"."reserved_bytes" >= 0),
	CONSTRAINT "storage_nodes_used_within_capacity_ck" CHECK ("storage_nodes"."used_bytes" <= "storage_nodes"."capacity_bytes"),
	CONSTRAINT "storage_nodes_reserved_within_capacity_ck" CHECK ("storage_nodes"."reserved_bytes" < "storage_nodes"."capacity_bytes"),
	CONSTRAINT "storage_nodes_weight_range_ck" CHECK ("storage_nodes"."weight" between 1 and 10000),
	CONSTRAINT "storage_nodes_state_ck" CHECK ("storage_nodes"."state" in ('registering','joining','ready','degraded','draining','offline','disabled','removed'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "storage_node_bootstrap_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"node_id" text NOT NULL,
	"label" text NOT NULL,
	"region" text NOT NULL,
	"endpoint" text,
	"capacity_bytes" bigint,
	"weight" integer DEFAULT 100 NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_storage_node_id" text,
	"inventory" jsonb,
	"inventory_reported_at" timestamp with time zone,
	"inventory_source_ip" text,
	"install_stage" text,
	"install_stage_at" timestamp with time zone,
	"install_failed" boolean DEFAULT false NOT NULL,
	"plan" jsonb,
	"plan_approved_at" timestamp with time zone,
	"plan_approved_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "storage_node_bootstrap_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "storage_node_bootstrap_capacity_range_ck" CHECK ("storage_node_bootstrap_tokens"."capacity_bytes" between 1 and 1000000000000000),
	CONSTRAINT "storage_node_bootstrap_weight_range_ck" CHECK ("storage_node_bootstrap_tokens"."weight" between 1 and 10000)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_nodes_region_state_idx" ON "storage_nodes" USING btree ("region","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_nodes_failure_domain_idx" ON "storage_nodes" USING btree ("region","failure_domain") WHERE "storage_nodes"."failure_domain" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "storage_nodes_endpoint_key" ON "storage_nodes" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_node_bootstrap_tokens_unused_idx" ON "storage_node_bootstrap_tokens" USING btree ("expires_at") WHERE "storage_node_bootstrap_tokens"."used_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "storage_node_bootstrap_tokens_node_id_idx" ON "storage_node_bootstrap_tokens" USING btree ("node_id");--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "storage_node_id" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_storage_node_id_idx" ON "api_keys" USING btree ("storage_node_id") WHERE "api_keys"."storage_node_id" is not null;--> statement-breakpoint
-- THE MACHINE-BINDING CHECK GOES FROM TWO COLUMNS TO THREE.
--
-- The old constraint said "not (host_id and cache_node_id)". With a third
-- binding the pairwise form needs three clauses and a fourth would need six,
-- so it is replaced by the count form, which says the invariant itself: a
-- credential belongs to at most one machine.
--
-- SAFE ON A LIVE DATABASE, and the ordering is what makes it safe:
--
--   1. storage_node_id was added above and is NULL on every existing row, so
--      the new predicate is satisfied by the entire table before it is
--      declared — it is strictly a superset of what the old one already
--      enforced, never a rule rows might be violating.
--   2. It is added NOT VALID first, which takes the ACCESS EXCLUSIVE lock for
--      a catalogue write only and does not scan. VALIDATE then does the scan
--      under SHARE UPDATE EXCLUSIVE, which does not block reads or writes.
--   3. The old constraint is dropped only after the new one is in force, so
--      there is no instant at which api_keys is unconstrained.
--
-- Idempotent: the whole block is skipped once the canonical constraint already
-- names storage_node_id, which is the only observable difference between the
-- old rule and the new one.
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		 WHERE conname = 'api_keys_one_machine_binding_ck'
		   AND conrelid = 'api_keys'::regclass
		   AND pg_get_constraintdef(oid) LIKE '%storage_node_id%'
	) THEN
		RETURN;
	END IF;
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		 WHERE conname = 'api_keys_one_machine_binding_v2_ck'
		   AND conrelid = 'api_keys'::regclass
	) THEN
		ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_one_machine_binding_v2_ck";
	END IF;
	ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_one_machine_binding_v2_ck"
		CHECK (("api_keys"."host_id" is not null)::int
		     + ("api_keys"."cache_node_id" is not null)::int
		     + ("api_keys"."storage_node_id" is not null)::int <= 1) NOT VALID;
	ALTER TABLE "api_keys" VALIDATE CONSTRAINT "api_keys_one_machine_binding_v2_ck";
	IF EXISTS (
		SELECT 1 FROM pg_constraint
		 WHERE conname = 'api_keys_one_machine_binding_ck'
		   AND conrelid = 'api_keys'::regclass
	) THEN
		ALTER TABLE "api_keys" DROP CONSTRAINT "api_keys_one_machine_binding_ck";
	END IF;
	-- Rename into the canonical name schema.ts declares, now that the old
	-- occupant of that name is gone. A rename rather than a second add+drop so
	-- the table is never momentarily without the rule.
	ALTER TABLE "api_keys" RENAME CONSTRAINT "api_keys_one_machine_binding_v2_ck"
		TO "api_keys_one_machine_binding_ck";
END
$$;
