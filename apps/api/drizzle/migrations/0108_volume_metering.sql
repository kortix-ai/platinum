-- Opt-in metering for Volumes and their snapshots.
--
-- ONE PRODUCT, ONE RATE. A tenant asks for a Volume with a name and a capacity;
-- the engine behind it (local | object_fuse | juicefs) is an operational choice
-- they never made and cannot change, so it must not reach their invoice. Every
-- volume meters as resource_kind 'volume', legacy rows included. See
-- 0104_volume_product_kind.sql for the same argument about the product word.
--
-- QUANTITY IS PROVISIONED CAPACITY, not bytes written. That is what the customer
-- chose, what the capacity ceiling enforces, and what makes a bill predictable:
-- an idle 5 GiB volume costs the same as a full one. It also needs no guest
-- telemetry, so no measurement can go stale and no time has to be forgiven.
-- A snapshot has no provisioned number, so it meters the bytes it stores.
--
-- Transitions create intervals; sample ticks do not. Daily receipts and integer
-- debits commit together with the interval watermark, so a crash cannot bill
-- twice and cannot silently skip a day.
--
-- The table DDL above this line is drizzle-generated from schema.ts. Everything
-- below is the part drizzle cannot express: constraints, defaults, and the
-- trigger machinery that makes a transition impossible to miss.

CREATE TABLE IF NOT EXISTS "volume_billing_config_epochs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"effective_at" timestamp with time zone NOT NULL,
	"settings" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_billing_intervals" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"resource_kind" text NOT NULL,
	"source_kind" text NOT NULL,
	"billable_bytes" bigint NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"settled_through" timestamp with time zone NOT NULL,
	"last_attempt_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_billing_usage" (
	"org_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"resource_kind" text NOT NULL,
	"usage_day" text NOT NULL,
	"cost_numerator" numeric NOT NULL,
	"chargeable_numerator" numeric NOT NULL,
	"gib_hours" numeric NOT NULL,
	"exact_micros" numeric NOT NULL,
	"chargeable_micros" numeric NOT NULL,
	"amount_micros" bigint NOT NULL,
	"debited_micros" bigint NOT NULL,
	"uniform" boolean NOT NULL,
	"last_bytes" bigint NOT NULL,
	"last_rate" numeric NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"settled_through" timestamp with time zone NOT NULL,
	CONSTRAINT "volume_billing_usage_org_id_resource_kind_resource_id_usage_day_pk" PRIMARY KEY("org_id","resource_kind","resource_id","usage_day")
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_billing_intervals" ADD CONSTRAINT "volume_billing_intervals_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "volume_billing_usage" ADD CONSTRAINT "volume_billing_usage_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_billing_config_epochs_time_idx" ON "volume_billing_config_epochs" USING btree ("effective_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "volume_billing_intervals_open_uq" ON "volume_billing_intervals" USING btree ("source_kind","resource_id") WHERE "volume_billing_intervals"."ended_at" is null;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_billing_intervals_pending_idx" ON "volume_billing_intervals" USING btree ("last_attempt_at","settled_through","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_billing_usage_org_day_idx" ON "volume_billing_usage" USING btree ("org_id","usage_day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_billing_usage_day_idx" ON "volume_billing_usage" USING btree ("usage_day");

--> statement-breakpoint
-- Constraints and defaults drizzle does not generate. Written as ALTERs so the
-- generated DDL above stays byte-identical to what `db:gen` would re-emit.
ALTER TABLE volume_billing_intervals
 ADD CONSTRAINT volume_billing_intervals_kind_ck CHECK (resource_kind IN ('volume','volume_snapshot')),
 ADD CONSTRAINT volume_billing_intervals_source_ck CHECK (source_kind IN ('volumes','volume_snapshots')),
 ADD CONSTRAINT volume_billing_intervals_bytes_ck CHECK (billable_bytes >= 0),
 ADD CONSTRAINT volume_billing_intervals_span_ck CHECK (ended_at IS NULL OR ended_at >= started_at),
 ALTER COLUMN last_attempt_at SET DEFAULT 'epoch';
--> statement-breakpoint
ALTER TABLE volume_billing_usage
 ALTER COLUMN cost_numerator TYPE numeric(78,0), ALTER COLUMN cost_numerator SET DEFAULT 0,
 ALTER COLUMN chargeable_numerator TYPE numeric(78,0), ALTER COLUMN chargeable_numerator SET DEFAULT 0,
 ALTER COLUMN gib_hours TYPE numeric(38,18), ALTER COLUMN gib_hours SET DEFAULT 0,
 ALTER COLUMN exact_micros TYPE numeric(38,12), ALTER COLUMN exact_micros SET DEFAULT 0,
 ALTER COLUMN chargeable_micros TYPE numeric(38,12), ALTER COLUMN chargeable_micros SET DEFAULT 0,
 ALTER COLUMN amount_micros SET DEFAULT 0,
 ALTER COLUMN debited_micros SET DEFAULT 0,
 ALTER COLUMN uniform SET DEFAULT true,
 ALTER COLUMN last_bytes SET DEFAULT 0,
 ALTER COLUMN last_rate SET DEFAULT 0;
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
