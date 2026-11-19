-- A change that only stops a resource's bill (a volume delete, a scratch disk
-- leaving its host) no longer waits on the volume meter.
--
-- volume_billing_record took the open interval FOR UPDATE to end it, and the
-- meter (volumeMetering.ts sampleVolumeBilling) holds intervals FOR UPDATE
-- while it settles them. Prod 2026-10-30: DELETE /v1/volumes/<id> waited out
-- the 30 s statement_timeout (SQLSTATE 57014) three times behind a 33-50 s
-- meter transaction.
--
-- Now such a change claims the interval SKIP LOCKED. When the meter holds it,
-- the close is recorded in volume_billing_interval_closes at the time it
-- happened, and the meter (or the next change that does hold the interval)
-- ends the interval there. The shared advisory lock pairs with the meter's
-- check (pg_try_advisory_lock on the same key, released at once): a close the
-- meter cannot see yet is one still in flight, and the meter leaves that
-- interval for its next pass instead of settling past the close.
--
-- Every other path is 0160's, except that a pending close is honored: the
-- unlocked no-op check does not return over one, and a locked close ends the
-- interval at the earlier of the two times. Expand-only: a CP that does not
-- read the new table sees intervals ended exactly as before whenever the
-- trigger could take the lock, which is always unless the meter holds it.
CREATE TABLE IF NOT EXISTS "volume_billing_interval_closes" (
	"interval_id" bigint PRIMARY KEY NOT NULL,
	"ended_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION volume_billing_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; billable bigint; active boolean := false; at_time timestamptz;
 existing volume_billing_intervals%ROWTYPE; is_enabled boolean; open_id bigint; marked timestamptz;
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
 ELSIF source = 'sandbox_scratch_disks' THEN
  org := row_data->>'org_id';
  kind := 'scratch';
  billable := greatest(0,coalesce((row_data->>'allocated_bytes')::bigint,0));
  active := row_data->>'state' = 'present';
 ELSE RAISE EXCEPTION 'unsupported volume billing source %',source; END IF;

 -- Nothing to record: the open interval already bills exactly this (0160),
 -- and no close of it is pending.
 IF NOT removed AND active AND EXISTS (
   SELECT 1 FROM volume_billing_intervals i
    WHERE i.source_kind=source AND i.resource_id=rid AND i.ended_at IS NULL
      AND ROW(i.org_id,i.resource_kind,i.billable_bytes) IS NOT DISTINCT FROM ROW(org,kind,billable)
      AND NOT EXISTS (SELECT 1 FROM volume_billing_interval_closes c WHERE c.interval_id=i.id)) THEN
  RETURN;
 END IF;
 IF removed OR NOT active THEN
  -- Only a close, and no new interval: never wait on the meter for it.
  SELECT id INTO open_id FROM volume_billing_intervals
   WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL;
  IF open_id IS NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtext('volume-billing-close'),(open_id % 2147483647)::int);
  SELECT * INTO existing FROM volume_billing_intervals
   WHERE id=open_id AND ended_at IS NULL FOR UPDATE SKIP LOCKED;
  IF existing.id IS NULL THEN
   -- Held by the meter. Read the time after the shared lock: a meter that
   -- passed its check before it settles through a time it took earlier still.
   at_time := date_trunc('milliseconds',coalesce(nullif(current_setting('platinum.billing_at',true),'')::timestamptz,clock_timestamp()));
   INSERT INTO volume_billing_interval_closes(interval_id,ended_at) VALUES(open_id,at_time)
    ON CONFLICT (interval_id) DO UPDATE SET ended_at=least(volume_billing_interval_closes.ended_at,excluded.ended_at);
   RETURN;
  END IF;
 ELSE
  SELECT * INTO existing FROM volume_billing_intervals
   WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL FOR UPDATE;
 END IF;
 IF existing.id IS NOT NULL THEN
  SELECT ended_at INTO marked FROM volume_billing_interval_closes WHERE interval_id=existing.id;
 END IF;
 IF existing.id IS NOT NULL AND marked IS NULL AND NOT removed AND active
  AND ROW(existing.org_id,existing.resource_kind,existing.billable_bytes)
   IS NOT DISTINCT FROM ROW(org,kind,billable) THEN RETURN; END IF;
 IF existing.id IS NOT NULL THEN
  UPDATE volume_billing_intervals SET ended_at=greatest(least(coalesce(marked,at_time),at_time),started_at) WHERE id=existing.id;
  IF marked IS NOT NULL THEN DELETE FROM volume_billing_interval_closes WHERE interval_id=existing.id; END IF;
 END IF;
 SELECT coalesce((settings->>'flags.bill_volumes')::boolean,false)
        AND coalesce(settings->>'billing.write_mode','events') <> 'disabled' INTO is_enabled
 FROM volume_billing_config_epochs ORDER BY id DESC LIMIT 1;
 IF NOT removed AND active AND is_enabled THEN
  INSERT INTO volume_billing_intervals(org_id,resource_id,resource_kind,source_kind,billable_bytes,started_at,settled_through)
  VALUES(org,rid,kind,source,billable,at_time,at_time);
 END IF;
END $$;
