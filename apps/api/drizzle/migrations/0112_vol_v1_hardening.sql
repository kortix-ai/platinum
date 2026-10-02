DROP INDEX IF EXISTS "volumes_org_live_name_ci_uq";--> statement-breakpoint
ALTER TABLE "templates" ADD COLUMN "guest_caps" jsonb;--> statement-breakpoint
ALTER TABLE "volume_merge_jobs" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_merge_jobs" ADD COLUMN "not_before" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commit_intents_finished_idx" ON "volume_commit_intents" USING btree ("finished_at") WHERE "volume_commit_intents"."state" <> 'active';--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commits_json_pending_idx" ON "volume_commits" USING btree ("created_at") WHERE "volume_commits"."s3_written" = false;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commits_expired_idx" ON "volume_commits" USING btree ("expired_at") WHERE "volume_commits"."expired_at" is not null and "volume_commits"."purged_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_commits_purged_idx" ON "volume_commits" USING btree ("purged_at") WHERE "volume_commits"."purged_at" is not null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_merge_jobs_finished_idx" ON "volume_merge_jobs" USING btree ("finished_at") WHERE "volume_merge_jobs"."state" in ('done','failed');--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_mounts_ended_idx" ON "volume_mounts" USING btree ("unmounted_at") WHERE "volume_mounts"."unmounted_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volumes_legacy_org_live_name_ci_uq" ON "volumes" USING btree ("org_id",lower("name")) WHERE "volumes"."deleted_at" is null and "volumes"."driver" is distinct from 'vold';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volumes_org_live_name_ci_uq" ON "volumes" USING btree ("org_id",lower("name")) WHERE "volumes"."deleted_at" is null and "volumes"."driver" = 'vold';--> statement-breakpoint
-- Hand-written, as in 0108 and 0111: billing stops for the retired volume
-- engines. Their rows stay (an operator imports each into a v1 volume and
-- retires it), but no v1 route can reach, read or delete them, so charging for
-- them would bill customers for storage they can no longer use. A vold volume
-- still bills its unique stored bytes; every other row, and every legacy
-- snapshot, is simply not active. Everything else is verbatim from 0111.
CREATE OR REPLACE FUNCTION volume_billing_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; billable bigint; active boolean := false; at_time timestamptz;
 existing volume_billing_intervals%ROWTYPE; is_enabled boolean;
BEGIN
 rid := row_data->>'id'; at_time := date_trunc('milliseconds',clock_timestamp());
 IF source = 'volumes' THEN
  org := row_data->>'org_id';
  kind := 'volume';
  -- Stored unique bytes, written only by the daily block sweep. Legacy
  -- engines bill nothing (see the header).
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
--> statement-breakpoint
-- End the open intervals of legacy rows now. The settler bills each one up to
-- this instant and then reclaims it, exactly as it does for a deleted volume.
UPDATE volume_billing_intervals i SET ended_at = greatest(date_trunc('milliseconds', clock_timestamp()), i.started_at)
 WHERE i.ended_at IS NULL
   AND (i.source_kind = 'volume_snapshots'
        OR (i.source_kind = 'volumes' AND NOT EXISTS (
              SELECT 1 FROM volumes v WHERE v.id = i.resource_id AND v.driver = 'vold')));
