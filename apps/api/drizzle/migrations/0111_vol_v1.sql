CREATE TABLE IF NOT EXISTS "volume_commit_intents" (
	"id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"host_id" text NOT NULL,
	"mount_id" text,
	"commit_id" text NOT NULL,
	"base_commit_id" text,
	"state" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_commits" (
	"id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"seq" bigint,
	"on_head" boolean DEFAULT false NOT NULL,
	"kind" text NOT NULL,
	"parent_id" text,
	"base_id" text,
	"merged_from" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"author_kind" text NOT NULL,
	"author_id" text,
	"sandbox_id" text,
	"mount_id" text,
	"image_sha" text NOT NULL,
	"index_sha" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"logical_bytes" bigint DEFAULT 0 NOT NULL,
	"file_count" bigint DEFAULT 0 NOT NULL,
	"stats" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"overwritten" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"overwritten_count" integer DEFAULT 0 NOT NULL,
	"s3_written" boolean DEFAULT false NOT NULL,
	"expired_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_commits_kind_ck" CHECK ("volume_commits"."kind" in ('init','fast','side','merge','api','restore','fork','import','orphan'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_merge_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"seq" bigserial NOT NULL,
	"side_commit_id" text NOT NULL,
	"sub_path" text DEFAULT '' NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"command_id" text,
	"result_commit_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "volume_merge_jobs_side_commit_id_unique" UNIQUE("side_commit_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_mounts" (
	"id" text PRIMARY KEY NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"sandbox_id" text NOT NULL,
	"host_id" text,
	"mount_path" text NOT NULL,
	"sub_path" text DEFAULT '' NOT NULL,
	"read_only" boolean DEFAULT false NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"base_commit_id" text,
	"mounted_commit_id" text,
	"last_commit_id" text,
	"last_commit_at" timestamp with time zone,
	"dirty_bytes" bigint DEFAULT 0 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"device_id" text,
	"serial" text,
	"command_id" text,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"unmounted_at" timestamp with time zone,
	CONSTRAINT "volume_mounts_state_ck" CHECK ("volume_mounts"."state" in ('pending','mounted','pulling','unmounting','unmounted','unflushed','parked','lost','failed'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_subimages" (
	"volume_id" text NOT NULL,
	"commit_id" text NOT NULL,
	"sub_path" text NOT NULL,
	"image_sha" text NOT NULL,
	"index_sha" text NOT NULL,
	"size_bytes" bigint NOT NULL,
	"content_bytes" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_subimages_volume_id_commit_id_sub_path_pk" PRIMARY KEY("volume_id","commit_id","sub_path")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_tags" (
	"volume_id" text NOT NULL,
	"name" text NOT NULL,
	"commit_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_tags_volume_id_name_pk" PRIMARY KEY("volume_id","name")
);
--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "vol_v" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "vol_config_fingerprint" text;--> statement-breakpoint
ALTER TABLE "hosts" ADD COLUMN "vol_l1_bytes" bigint;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "head_commit_id" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "commit_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "max_bytes" bigint;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "logical_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "file_count" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "unique_bytes" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "last_commit_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "temporary" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "temp_heartbeat_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "gateway_host_id" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "region" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "forked_from_volume_id" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "forked_from_commit_id" text;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "vol_format" integer;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_commits" ADD CONSTRAINT "volume_commits_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_merge_jobs" ADD CONSTRAINT "volume_merge_jobs_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_mounts" ADD CONSTRAINT "volume_mounts_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_mounts" ADD CONSTRAINT "volume_mounts_host_id_hosts_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_subimages" ADD CONSTRAINT "volume_subimages_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_tags" ADD CONSTRAINT "volume_tags_volume_id_volumes_id_fk" FOREIGN KEY ("volume_id") REFERENCES "public"."volumes"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_org_active_idx" ON "volume_commit_intents" USING btree ("org_id","created_at") WHERE "volume_commit_intents"."state" = 'active';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_commit_idx" ON "volume_commit_intents" USING btree ("commit_id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_commits_volume_seq_uq" ON "volume_commits" USING btree ("volume_id","seq") WHERE "volume_commits"."seq" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commits_volume_created_idx" ON "volume_commits" USING btree ("volume_id","created_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_merge_jobs_volume_pending_idx" ON "volume_merge_jobs" USING btree ("volume_id","seq") WHERE "volume_merge_jobs"."state" in ('pending','running');--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_mounts_live_sandbox_path_uq" ON "volume_mounts" USING btree ("sandbox_id","mount_path") WHERE "volume_mounts"."unmounted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_mounts_volume_state_idx" ON "volume_mounts" USING btree ("volume_id","state");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_mounts_host_idx" ON "volume_mounts" USING btree ("host_id") WHERE "volume_mounts"."unmounted_at" is null;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volumes" ADD CONSTRAINT "volumes_gateway_host_id_hosts_id_fk" FOREIGN KEY ("gateway_host_id") REFERENCES "public"."hosts"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volumes_vold_org_live_idx" ON "volumes" USING btree ("org_id","created_at") WHERE "volumes"."driver" = 'vold' and "volumes"."deleted_at" is null;
--> statement-breakpoint
-- Volumes v1. The DDL above this line is drizzle-generated from schema.ts.
-- Below is what drizzle cannot express, written by hand as in 0108: the two
-- CHECKs on volumes are loosened to admit type='vol'/driver='vold' (NOT VALID
-- then VALIDATE: every existing row already satisfies the wider check, so the
-- validate is a scan with no rewrite and never blocks writers), the driver
-- trigger learns the vol branch, and billing reads unique_bytes for vold rows.
-- Expand-only: nothing is dropped and every existing reader keeps working.
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_type_ck";
--> statement-breakpoint
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_type_ck" CHECK ("type" IN ('local','shared','vol')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "volumes" VALIDATE CONSTRAINT "volumes_type_ck";
--> statement-breakpoint
ALTER TABLE "volumes" DROP CONSTRAINT IF EXISTS "volumes_driver_ck";
--> statement-breakpoint
ALTER TABLE "volumes" ADD CONSTRAINT "volumes_driver_ck" CHECK ("driver" IS NULL
  OR ("type"='local' AND "driver"='local')
  OR ("type"='shared' AND "driver" IN ('object_fuse','juicefs'))
  OR ("type"='vol' AND "driver"='vold')) NOT VALID;
--> statement-breakpoint
ALTER TABLE "volumes" VALIDATE CONSTRAINT "volumes_driver_ck";
--> statement-breakpoint
-- volume_driver_default() (0066): the vol branch added, everything else verbatim.
CREATE OR REPLACE FUNCTION volume_driver_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.driver IS NULL THEN
    NEW.driver := CASE WHEN NEW.type='local' THEN 'local' WHEN NEW.type='vol' THEN 'vold' ELSE 'object_fuse' END;
  END IF;
  IF TG_OP='UPDATE' AND NEW.driver IS DISTINCT FROM OLD.driver THEN
    RAISE EXCEPTION 'volume driver is immutable' USING ERRCODE='23514';
  END IF;
  IF (NEW.type='local' AND NEW.driver<>'local')
     OR (NEW.type='shared' AND NEW.driver NOT IN ('object_fuse','juicefs'))
     OR (NEW.type='vol' AND NEW.driver<>'vold') THEN
    RAISE EXCEPTION 'volume driver does not match volume type' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
-- volume_billing_record() (0108) with ONE change inside the volumes branch: a
-- vold volume bills its unique stored bytes, which only the daily block sweep
-- writes, instead of a provisioned size. Everything else is verbatim.
CREATE OR REPLACE FUNCTION volume_billing_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; billable bigint; active boolean := false; at_time timestamptz;
 existing volume_billing_intervals%ROWTYPE; is_enabled boolean;
BEGIN
 rid := row_data->>'id'; at_time := date_trunc('milliseconds',clock_timestamp());
 IF source = 'volumes' THEN
  org := row_data->>'org_id';
  -- One kind for every engine and for legacy rows. See the header.
  kind := 'volume';
  -- Provisioned capacity for the legacy engines; stored unique bytes for vold.
  -- usage_bytes is deliberately NOT read here.
  billable := CASE WHEN row_data->>'driver'='vold'
    THEN greatest(0,coalesce((row_data->>'unique_bytes')::bigint,0))
    ELSE greatest(0,coalesce((row_data->>'size_gb')::bigint,0))*1073741824 END;
  -- 'pending' has no storage yet and a failed create never had any.
  active := row_data->>'state' NOT IN ('pending','deleted','failed')
            AND row_data->>'deleted_at' IS NULL
            AND row_data->>'deletion_started_at' IS NULL;
 ELSIF source = 'volume_snapshots' THEN
  org := row_data->>'org_id'; kind := 'volume_snapshot';
  -- A snapshot stores bytes rather than reserving a capacity, so each engine
  -- reports the figure that is real for it. size_gb is the local image size;
  -- juicefs knows its logical bytes; an object snapshot knows its physical.
  billable := CASE
    WHEN row_data->>'type' = 'local' THEN greatest(0,coalesce((row_data->>'size_gb')::bigint,0))*1073741824
    WHEN row_data->>'driver' = 'juicefs' THEN greatest(0,coalesce((row_data->>'logical_bytes')::bigint,0))
    ELSE greatest(0,coalesce((row_data->>'physical_bytes')::bigint,0)) END;
  active := row_data->>'state' = 'ready' AND row_data->>'deleted_at' IS NULL;
 ELSE RAISE EXCEPTION 'unsupported volume billing source %',source; END IF;

 SELECT * INTO existing FROM volume_billing_intervals
  WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL FOR UPDATE;
 -- Nothing that affects the bill changed: leave the open interval alone so an
 -- unrelated column update does not fragment a day into transitions.
 IF existing.id IS NOT NULL AND NOT removed AND active
  AND ROW(existing.org_id,existing.resource_kind,existing.billable_bytes)
   IS NOT DISTINCT FROM ROW(org,kind,billable) THEN RETURN; END IF;
 IF existing.id IS NOT NULL THEN
  UPDATE volume_billing_intervals SET ended_at=greatest(at_time,started_at) WHERE id=existing.id;
 END IF;
 SELECT coalesce((settings->>'flags.bill_volumes')::boolean,false)
        AND coalesce(settings->>'billing.write_mode','events') <> 'disabled' INTO is_enabled
 FROM volume_billing_config_epochs ORDER BY id DESC LIMIT 1;
 IF NOT removed AND active AND is_enabled THEN
  INSERT INTO volume_billing_intervals(org_id,resource_id,resource_kind,source_kind,billable_bytes,started_at,settled_through)
  VALUES(org,rid,kind,source,billable,at_time,at_time);
 END IF;
END $$;