-- volume_billing_record() from 0159 with ONE change: when the open interval
-- already matches the row, return before taking its lock.
--
-- Every UPDATE of a volumes row fires this function, including a commit's head
-- move (head_commit_id, commit_seq, durable_seq), which changes nothing it
-- bills. It still took the open interval FOR UPDATE, and the meter
-- (volumeMetering.ts sampleVolumeBilling) holds up to 200 intervals FOR UPDATE
-- for its whole settlement transaction. Prod 2026-10-29: head moves waited
-- 26 s on Lock/transactionid behind a 34 s pass and hit the 30 s
-- statement_timeout (SQLSTATE 57014), failing commits and merges.
--
-- The unlocked check returns only when the locked path would have returned
-- (existing open interval, matching org, kind and bytes), so every interval
-- written is the same as before. Everything else is verbatim from 0159.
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
 ELSIF source = 'sandbox_scratch_disks' THEN
  org := row_data->>'org_id';
  kind := 'scratch';
  billable := greatest(0,coalesce((row_data->>'allocated_bytes')::bigint,0));
  active := row_data->>'state' = 'present';
 ELSE RAISE EXCEPTION 'unsupported volume billing source %',source; END IF;

 -- Nothing to record: the open interval already bills exactly this. Read it
 -- without a lock and return. Only volume_billing_record ends or opens an
 -- interval, always under the resource row lock the caller holds here, and the
 -- meter only moves settled_through and last_attempt_at, so this answer is
 -- the one the locked read below would give.
 IF NOT removed AND active AND EXISTS (
   SELECT 1 FROM volume_billing_intervals
    WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL
      AND ROW(org_id,resource_kind,billable_bytes) IS NOT DISTINCT FROM ROW(org,kind,billable)) THEN
  RETURN;
 END IF;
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
