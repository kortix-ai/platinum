-- Node share, control-plane model (docs/internal/volume-node-share-plan.md, P1c).
--
-- volume_node_replicas: a volume's replica on one compute node, the single
-- host-mounted filesystem every node-shared attachment on that host will serve
-- from. At most one live (closed_at IS NULL) replica per (volume, host).
--
-- volume_mounts.share_requested / share_effective / share_fallback_reason /
-- replica_id: what an attachment asked for, what the control plane decided,
-- and why a 'node' request runs private. All nullable: existing rows and code
-- are unaffected, and nothing reads them to change behaviour until the
-- runtime path ships (P1d) behind flags.vol_node_share_enabled.
--
CREATE TABLE IF NOT EXISTS "volume_node_replicas" (
	"id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"host_id" text NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'opening' NOT NULL,
	"mounted_commit_id" text,
	"last_commit_id" text,
	"applied_seq" bigint,
	"hb_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "volume_node_replicas_state_ck" CHECK ("volume_node_replicas"."state" in ('opening','open','closing','closed','fenced','failed'))
);
--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "share_requested" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "share_effective" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "replica_id" text;--> statement-breakpoint
ALTER TABLE "volume_mounts" ADD COLUMN "share_fallback_reason" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_node_replicas" ADD CONSTRAINT "volume_node_replicas_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_node_replicas" ADD CONSTRAINT "volume_node_replicas_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_node_replicas_live_volume_host_uq" ON "volume_node_replicas" USING btree ("volume_id","host_id") WHERE "volume_node_replicas"."closed_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_node_replicas_host_idx" ON "volume_node_replicas" USING btree ("host_id") WHERE "volume_node_replicas"."closed_at" is null;