-- Fast volume commits: metadata the host sends inline with a commit is held in
-- volume_commit_meta until it is in S3, fast-acked blocks not yet in S3 are
-- tracked in volume_pending_blocks, and volumes.durable_seq records the
-- highest head seq whose blocks are all in S3. Expand-only: every existing
-- commit is already in S3 (meta_flushed defaults to true), and old code keeps
-- working against these tables untouched.
CREATE TABLE IF NOT EXISTS "volume_commit_meta" (
	"commit_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"org_id" text NOT NULL,
	"kind" text NOT NULL,
	"sha" text NOT NULL,
	"body" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "volume_commit_meta_commit_id_kind_sha_pk" PRIMARY KEY("commit_id","kind","sha"),
	CONSTRAINT "volume_commit_meta_kind_ck" CHECK ("volume_commit_meta"."kind" in ('image','index','maps','idx'))
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_pending_blocks" (
	"commit_id" text NOT NULL,
	"sha" text NOT NULL,
	"org_id" text NOT NULL,
	"volume_id" text NOT NULL,
	"host_id" text NOT NULL,
	"l2_node" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lost_at" timestamp with time zone,
	CONSTRAINT "volume_pending_blocks_commit_id_sha_pk" PRIMARY KEY("commit_id","sha")
);
--> statement-breakpoint
ALTER TABLE "volume_commits" ADD COLUMN "meta_flushed" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "volumes" ADD COLUMN "durable_seq" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_commit_meta" ADD CONSTRAINT "volume_commit_meta_commit_id_volume_commits_id_fk" FOREIGN KEY ("commit_id") REFERENCES "public"."volume_commits"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_meta_org_kind_sha_idx" ON "volume_commit_meta" USING btree ("org_id","kind","sha");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_blocks_volume_idx" ON "volume_pending_blocks" USING btree ("volume_id") WHERE "volume_pending_blocks"."lost_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_blocks_host_sha_idx" ON "volume_pending_blocks" USING btree ("host_id","sha");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_blocks_org_sha_idx" ON "volume_pending_blocks" USING btree ("org_id","sha");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_pending_blocks_lost_idx" ON "volume_pending_blocks" USING btree ("lost_at") WHERE "volume_pending_blocks"."lost_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commits_meta_pending_idx" ON "volume_commits" USING btree ("created_at") WHERE "volume_commits"."meta_flushed" = false;--> statement-breakpoint
-- Every existing head is in S3 already.
UPDATE "volumes" SET "durable_seq" = "commit_seq" WHERE "driver" = 'vold' AND "durable_seq" <> "commit_seq";--> statement-breakpoint
-- Hand-written, as in 0108, 0111 and 0112: volume_billing_record() with ONE
-- change, the instant it records. A transaction that sets
-- platinum.billing_at (SET LOCAL) has every interval it ends or starts stamp
-- that instant instead of its own clock_timestamp(). The legacy import
-- hand-off ends the legacy row's interval and starts the v1 volume's in one
-- transaction, and with one instant there is neither a gap nor an overlap
-- between them. Unset, the function behaves exactly as before. Everything
-- else is verbatim from 0112.
CREATE OR REPLACE FUNCTION volume_billing_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; billable bigint; active boolean := false; at_time timestamptz;
 existing volume_billing_intervals%ROWTYPE; is_enabled boolean;
BEGIN
 rid := row_data->>'id';
 at_time := date_trunc('milliseconds',coalesce(nullif(current_setting('platinum.billing_at',true),'')::timestamptz,clock_timestamp()));
 IF source = 'volumes' THEN
  org := row_data->>'org_id';
  kind := 'volume';
  -- Stored unique bytes, written only by the daily block sweep. Legacy
  -- engines bill nothing (see 0112).
  billable := CASE WHEN row_data->>'driver'='vold'
    THEN greatest(0,coalesce((row_data->>'unique_bytes')::bigint,0)) ELSE 0 END;
  active := row_data->>'driver' = 'vold'
            AND row_data->>'state' NOT IN ('pending','deleted','failed')
            AND row_data->>'deleted_at' IS NULL
            AND row_data->>'deletion_started_at' IS NULL;
 ELSIF source = 'volume_snapshots' THEN
  -- Snapshots belong to the retired engines only.
  org := row_data->>'org_id'; kind := 'volume_snapshot'; billable := 0; active := false;
 ELSE RAISE EXCEPTION 'unsupported volume billing source %',source; END IF;

 SELECT * INTO existing FROM volume_billing_intervals
  WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL FOR UPDATE;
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
