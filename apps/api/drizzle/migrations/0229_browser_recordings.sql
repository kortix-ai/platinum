-- Session recordings of browsers created with record: true (browsers/recordings.ts), and the
-- viewport a create may choose (browsers/fingerprint.ts withViewport). Expand-only.
--
-- browser_recordings and browser_recording_chunks are REGIONAL (db/ownership.ts), with the
-- browsers they record; the video is in the region's bucket, sealed per recording. browsers gains
-- four columns: `record` (false for every existing browser, a catalog-only ADD COLUMN with a
-- constant default), the collector's lease, the create's `viewport` and the recorder limits it was
-- created with (all nullable, no default).
--
-- Storage billing: a recording's sealed bytes bill as stored GiB-hours through the volume meter,
-- read from billed_bytes, which the collector copies from stored_bytes every 10 minutes and when the
-- recording ends (one interval every few minutes, not one per 2 MiB chunk),
-- like a Worker folder: resource_kind 'browser_recording', source 'browser_recordings', at
-- billing.volume_gib_hour_micros, charged only once billing.browser_recording_charge_enabled is
-- on (a new charge, shipped off: recorded in receipts and GET /v1/billing/events at $0 until then).
-- The hand-written part below follows 0165: the interval CHECKs gain the new kind and source
-- (NOT VALID, each a superset of the one it replaces), volume_billing_record() is 0165's with one
-- more source, volume_billing_capture_config() records the new key in every epoch, and a trigger
-- on browser_recordings feeds the meter on the columns billing reads (billed_bytes, deleted_at).
--
-- Numbered 0229 in the browser fold (#3923), after 0221-0228 of the same fold.
CREATE TABLE IF NOT EXISTS "browser_recording_chunks" (
	"recording_id" text NOT NULL,
	"seq" integer NOT NULL,
	"key" text NOT NULL,
	"offset" bigint NOT NULL,
	"bytes" integer NOT NULL,
	"stored_bytes" integer NOT NULL,
	"nonce" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_recording_chunks_recording_id_seq_pk" PRIMARY KEY("recording_id","seq")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "browser_recordings" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"browser_id" text NOT NULL,
	"guest_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"last_at" timestamp with time zone NOT NULL,
	"width" integer,
	"height" integer,
	"bytes" bigint DEFAULT 0 NOT NULL,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"billed_bytes" bigint DEFAULT 0 NOT NULL,
	"billed_at" timestamp with time zone,
	"chunks" integer DEFAULT 0 NOT NULL,
	"bucket" text NOT NULL,
	"key_enc" jsonb,
	"expires_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "record" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "recording_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "viewport" jsonb;--> statement-breakpoint
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "recording_limits" jsonb;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_recording_chunks" ADD CONSTRAINT "browser_recording_chunks_recording_id_browser_recordings_id_fk" FOREIGN KEY ("recording_id") REFERENCES "public"."browser_recordings"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_recordings" ADD CONSTRAINT "browser_recordings_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "browser_recordings" ADD CONSTRAINT "browser_recordings_browser_id_browsers_id_fk" FOREIGN KEY ("browser_id") REFERENCES "public"."browsers"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "browser_recordings_browser_guest_uniq" ON "browser_recordings" USING btree ("browser_id","guest_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_recordings_browser_started_idx" ON "browser_recordings" USING btree ("browser_id","started_at");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_recordings_expiry_idx" ON "browser_recordings" USING btree ("expires_at") WHERE "browser_recordings"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_recordings_open_idx" ON "browser_recordings" USING btree ("browser_id") WHERE "browser_recordings"."ended_at" is null and "browser_recordings"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "browser_recordings_org_live_idx" ON "browser_recordings" USING btree ("org_id") WHERE "browser_recordings"."deleted_at" is null;
--> statement-breakpoint
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_kind_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_kind_ck
 CHECK (resource_kind IN ('volume','volume_snapshot','scratch','worker_storage','browser_recording')) NOT VALID;--> statement-breakpoint
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_source_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_source_ck
 CHECK (source_kind IN ('volumes','volume_snapshots','sandbox_scratch_disks','worker_storage_usage','browser_recordings')) NOT VALID;--> statement-breakpoint
-- volume_billing_record() from 0165 with ONE change: the browser_recordings source. A recording
-- bills its sealed bytes (as last copied to billed_bytes) while it is not deleted. Everything else
-- is verbatim.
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
 ELSIF source = 'worker_storage_usage' THEN
  org := row_data->>'org_id';
  kind := 'worker_storage';
  billable := greatest(0,coalesce((row_data->>'stored_bytes')::bigint,0));
  active := row_data->>'gone_at' IS NULL;
 ELSIF source = 'browser_recordings' THEN
  org := row_data->>'org_id';
  kind := 'browser_recording';
  billable := greatest(0,coalesce((row_data->>'billed_bytes')::bigint,0));
  active := row_data->>'deleted_at' IS NULL;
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
--> statement-breakpoint
-- volume_billing_capture_config() from 0165 with one more key: whether recordings are charged.
CREATE OR REPLACE FUNCTION volume_billing_capture_config() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; settings jsonb;
BEGIN
 k := CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END;
 IF k NOT IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros',
  'billing.worker_storage_charge_enabled','billing.browser_recording_charge_enabled') THEN RETURN NULL; END IF;
 IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('volume-billing-config'));
 SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO settings FROM app_config
 WHERE key IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros',
  'billing.worker_storage_charge_enabled','billing.browser_recording_charge_enabled');
 INSERT INTO volume_billing_config_epochs(effective_at,settings)
 VALUES(date_trunc('milliseconds',clock_timestamp()),settings);
 RETURN NULL;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS volume_billing_browser_recording_transition ON browser_recordings;--> statement-breakpoint
CREATE TRIGGER volume_billing_browser_recording_transition
 AFTER INSERT OR DELETE OR UPDATE OF billed_bytes, deleted_at, org_id ON browser_recordings
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_resource();
