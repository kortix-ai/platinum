CREATE TABLE IF NOT EXISTS "cache_node_bootstrap_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"node_id" text NOT NULL,
	"label" text NOT NULL,
	"region" text NOT NULL,
	"endpoint" text NOT NULL,
	"capacity_bytes" bigint NOT NULL,
	"weight" integer DEFAULT 100 NOT NULL,
	"created_by" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"used_by_cache_node_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cache_node_bootstrap_tokens_token_hash_key" UNIQUE("token_hash"),
	CONSTRAINT "cache_node_bootstrap_capacity_range_ck" CHECK ("cache_node_bootstrap_tokens"."capacity_bytes" between 1 and 32000000000000),
	CONSTRAINT "cache_node_bootstrap_weight_range_ck" CHECK ("cache_node_bootstrap_tokens"."weight" between 1 and 10000)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cache_nodes" (
	"id" text PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"region" text NOT NULL,
	"endpoint" text NOT NULL,
	"state" text DEFAULT 'registering' NOT NULL,
	"capacity_bytes" bigint NOT NULL,
	"used_bytes" bigint DEFAULT 0 NOT NULL,
	"weight" integer DEFAULT 100 NOT NULL,
	"last_heartbeat" timestamp with time zone,
	"agent_version" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cache_nodes_capacity_range_ck" CHECK ("cache_nodes"."capacity_bytes" between 1 and 32000000000000),
	CONSTRAINT "cache_nodes_used_nonnegative_ck" CHECK ("cache_nodes"."used_bytes" >= 0),
	CONSTRAINT "cache_nodes_used_within_capacity_ck" CHECK ("cache_nodes"."used_bytes" <= "cache_nodes"."capacity_bytes"),
	CONSTRAINT "cache_nodes_weight_range_ck" CHECK ("cache_nodes"."weight" between 1 and 10000),
	CONSTRAINT "cache_nodes_state_ck" CHECK ("cache_nodes"."state" in ('registering','ready','draining','disabled'))
);
--> statement-breakpoint
-- IF NOT EXISTS is deliberate for development databases that ran this draft
-- before its original 0044/0045 identities collided with main. Those databases
-- already have the additive columns but do not have the canonical 0049 ledger
-- entry. Production never received the draft; fresh and current-main upgrades
-- take the ordinary add path.
ALTER TABLE "api_keys" ADD COLUMN IF NOT EXISTS "cache_node_id" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "snap_refs_sidecar_size" bigint;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "snap_refs_descriptor_key" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "snap_refs_descriptor_etag" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "snap_refs_generation" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "snap_capture_token" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cache_node_bootstrap_tokens_unused_idx" ON "cache_node_bootstrap_tokens" USING btree ("expires_at") WHERE "cache_node_bootstrap_tokens"."used_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cache_node_bootstrap_tokens_node_id_idx" ON "cache_node_bootstrap_tokens" USING btree ("node_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cache_nodes_region_state_idx" ON "cache_nodes" USING btree ("region","state");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cache_nodes_endpoint_key" ON "cache_nodes" USING btree ("endpoint");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "api_keys_cache_node_id_idx" ON "api_keys" USING btree ("cache_node_id") WHERE "api_keys"."cache_node_id" is not null;--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint
		 WHERE conname = 'api_keys_one_machine_binding_ck'
		   AND conrelid = 'api_keys'::regclass
	) THEN
		ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_one_machine_binding_ck"
			CHECK (not ("api_keys"."host_id" is not null and "api_keys"."cache_node_id" is not null));
	END IF;
END
$$;
