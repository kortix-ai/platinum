-- Opt-in metering for Volumes and their snapshots.
--
-- ONE PRODUCT, ONE RATE. A tenant asks for a Volume with a name and a capacity;
-- the engine behind it (local | object_fuse | juicefs) is an operational choice
-- they never made and cannot change, so it must not reach their invoice. Every
-- volume therefore meters as resource_kind 'volume', legacy rows included. See
-- 0104_volume_product_kind.sql for the same argument about the product word.
--
-- QUANTITY IS PROVISIONED CAPACITY, not bytes written. That is what the customer
-- chose, what the capacity ceiling enforces, and what makes a bill predictable:
-- an idle 5 GiB volume costs the same as a full one. It also needs no guest
-- telemetry, so no measurement can go stale and no time has to be forgiven.
-- A snapshot has no provisioned number, so it meters the bytes it actually
-- stores, taken from the engine-appropriate column.
--
-- Transitions create intervals; sample ticks do not. Daily receipts and integer
-- debits commit together with the interval watermark, so a crash cannot bill
-- twice and cannot silently skip a day.
CREATE TABLE volume_billing_intervals (
 id bigserial PRIMARY KEY,
 org_id text NOT NULL REFERENCES bauth_organization(id),
 resource_id text NOT NULL,
 resource_kind text NOT NULL CHECK (resource_kind IN ('volume','volume_snapshot')),
 source_kind text NOT NULL CHECK (source_kind IN ('volumes','volume_snapshots')),
 billable_bytes bigint NOT NULL CHECK (billable_bytes >= 0),
 started_at timestamptz NOT NULL,
 ended_at timestamptz,
 settled_through timestamptz NOT NULL,
 last_attempt_at timestamptz NOT NULL DEFAULT 'epoch',
 CHECK (ended_at IS NULL OR ended_at >= started_at)
);
--> statement-breakpoint
-- One open interval per resource. The partial unique index is what makes the
-- transition trigger idempotent under concurrent writers.
CREATE UNIQUE INDEX volume_billing_intervals_open_uq
 ON volume_billing_intervals(source_kind,resource_id) WHERE ended_at IS NULL;
--> statement-breakpoint
CREATE INDEX volume_billing_intervals_pending_idx
 ON volume_billing_intervals(last_attempt_at,settled_through,id);
--> statement-breakpoint
-- A price change must never reprice history. Each epoch freezes the settings
-- that were authorized at a moment, and settlement reads the epoch that covers
-- the slice rather than today's value.
CREATE TABLE volume_billing_config_epochs (
 id bigserial PRIMARY KEY,
 effective_at timestamptz NOT NULL,
 settings jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX volume_billing_config_epochs_time_idx ON volume_billing_config_epochs(effective_at,id);
--> statement-breakpoint
-- One receipt per resource per UTC day. cost_numerator keeps byte-milliseconds
-- as an exact integer so repeated partial settlement of the same day cannot
-- drift; amount_micros is the floor of it and is the only number ever debited.
CREATE TABLE volume_billing_usage (
 org_id text NOT NULL REFERENCES bauth_organization(id),
 resource_id text NOT NULL,
 resource_kind text NOT NULL,
 usage_day text NOT NULL,
 cost_numerator numeric(78,0) NOT NULL DEFAULT 0,
 chargeable_numerator numeric(78,0) NOT NULL DEFAULT 0,
 gib_hours numeric(38,18) NOT NULL DEFAULT 0,
 exact_micros numeric(38,12) NOT NULL DEFAULT 0,
 chargeable_micros numeric(38,12) NOT NULL DEFAULT 0,
 amount_micros bigint NOT NULL DEFAULT 0,
 debited_micros bigint NOT NULL DEFAULT 0,
 -- False once a day was settled from anything other than one contiguous run at
 -- one size and one price. It is the flag an invoice dispute starts from.
 uniform boolean NOT NULL DEFAULT true,
 last_bytes bigint NOT NULL DEFAULT 0,
 last_rate numeric NOT NULL DEFAULT 0,
 started_at timestamptz NOT NULL,
 settled_through timestamptz NOT NULL,
 PRIMARY KEY(org_id,resource_kind,resource_id,usage_day)
);
--> statement-breakpoint
CREATE INDEX volume_billing_usage_org_day_idx ON volume_billing_usage(org_id,usage_day);
--> statement-breakpoint
CREATE INDEX volume_billing_usage_day_idx ON volume_billing_usage(usage_day);
--> statement-breakpoint
CREATE FUNCTION volume_billing_capture_config() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; settings jsonb;
BEGIN
 k := CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END;
 IF k NOT IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros') THEN RETURN NULL; END IF;
 IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('volume-billing-config'));
 SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO settings FROM app_config
 WHERE key IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros');
 INSERT INTO volume_billing_config_epochs(effective_at,settings)
 VALUES(date_trunc('milliseconds',clock_timestamp()),settings);
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER volume_billing_config_epoch AFTER INSERT OR UPDATE OR DELETE ON app_config
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_config();
--> statement-breakpoint
INSERT INTO volume_billing_config_epochs(effective_at,settings)
 SELECT date_trunc('milliseconds',clock_timestamp()),coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
 FROM app_config WHERE key IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros');
--> statement-breakpoint
-- The caller holds the source row lock. Also serves lazy enrollment of rows that
-- predate opt-in: enrollment starts NOW and never back-bills history.
CREATE FUNCTION volume_billing_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; billable bigint; active boolean := false; at_time timestamptz;
 existing volume_billing_intervals%ROWTYPE; is_enabled boolean;
BEGIN
 rid := row_data->>'id'; at_time := date_trunc('milliseconds',clock_timestamp());
 IF source = 'volumes' THEN
  org := row_data->>'org_id';
  -- One kind for every engine and for legacy rows. See the header.
  kind := 'volume';
  -- Provisioned capacity. usage_bytes is deliberately NOT read here.
  billable := greatest(0,coalesce((row_data->>'size_gb')::bigint,0))*1073741824;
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
--> statement-breakpoint
CREATE FUNCTION volume_billing_capture_resource() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM volume_billing_record(TG_TABLE_NAME,CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END,TG_OP='DELETE');
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER volume_billing_volume_transition AFTER INSERT OR UPDATE OR DELETE ON volumes
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_resource();
--> statement-breakpoint
CREATE TRIGGER volume_billing_volume_snapshot_transition AFTER INSERT OR UPDATE OR DELETE ON volume_snapshots
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_resource();
