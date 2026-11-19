-- Billing correctness after the 2026-11-01 volume incident (expand-only).
--
-- 1. volume_billing_events: the volume meter now writes one immutable event per
--    stored resource per UTC day (or shorter, at a price change or its end),
--    in the transaction that settles it. GET /v1/billing/events serves them
--    beside billing_events. volume_billing_intervals gains the columns that
--    accumulate the event between settlements (every 60 s), so the feed gets
--    one row per resource-day, not one per pass.
-- 2. worker_storage_usage: the bytes each Worker's object-storage folder
--    holds, measured by listing it. A trigger records it through the volume
--    meter (resource_kind 'worker_storage'). It is charged at
--    billing.volume_gib_hour_micros only once billing.worker_storage_charge_enabled
--    is on (a new charge, shipped off; captured in the epochs below).
-- 3. org_internal_costs: per-org daily counters of work Platinum absorbs
--    (host commands, the block sweep). Internal, never billed.
--
-- Old code ignores every new column and table: the interval columns have
-- defaults, and the trigger function below differs from 0163 only by one
-- more source.
CREATE TABLE IF NOT EXISTS "org_internal_costs" (
	"org_id" text NOT NULL,
	"usage_day" text NOT NULL,
	"source" text NOT NULL,
	"op" text NOT NULL,
	"outcome" text NOT NULL,
	"events" integer DEFAULT 0 NOT NULL,
	"retries" integer DEFAULT 0 NOT NULL,
	"run_secs" numeric DEFAULT '0' NOT NULL,
	"units" bigint DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "org_internal_costs_org_id_usage_day_source_op_outcome_pk" PRIMARY KEY("org_id","usage_day","source","op","outcome")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "volume_billing_events" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"resource_kind" text NOT NULL,
	"resource_id" text NOT NULL,
	"resource_name" text,
	"region" text,
	"billable_bytes" bigint NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"gib_hours" numeric NOT NULL,
	"unit_price_micros" numeric NOT NULL,
	"amount_micros" bigint NOT NULL,
	"debited_micros" bigint NOT NULL,
	"ts" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "worker_storage_usage" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"worker" text NOT NULL,
	"stored_bytes" bigint DEFAULT 0 NOT NULL,
	"objects" integer DEFAULT 0 NOT NULL,
	"measured_at" timestamp with time zone NOT NULL,
	"gone_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_from" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_to" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_byte_ms" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_rate" numeric;--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_micros" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "volume_billing_intervals" ADD COLUMN "event_debited_micros" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "org_internal_costs_day_idx" ON "org_internal_costs" USING btree ("usage_day");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "volume_billing_events_org_ts_idx" ON "volume_billing_events" USING btree ("org_id","ts","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "worker_storage_usage_org_idx" ON "worker_storage_usage" USING btree ("org_id");
--> statement-breakpoint
-- Hand-written, as in 0159. The two interval CHECKs gain the worker storage
-- source, re-added NOT VALID: each is a superset of the one it replaces, so
-- every existing row satisfies it, and validating would scan the table under
-- an ACCESS EXCLUSIVE lock.
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_kind_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_kind_ck
 CHECK (resource_kind IN ('volume','volume_snapshot','scratch','worker_storage')) NOT VALID;--> statement-breakpoint
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_source_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_source_ck
 CHECK (source_kind IN ('volumes','volume_snapshots','sandbox_scratch_disks','worker_storage_usage')) NOT VALID;--> statement-breakpoint
-- volume_billing_record() from 0163 (0164 does not touch it) with ONE change: the worker_storage_usage
-- source. A Worker's folder bills its measured bytes while it exists
-- (gone_at NULL). Everything else is verbatim from 0163.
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
-- volume_billing_capture_config() from 0159 with one more key: whether Worker
-- storage is charged (billing.worker_storage_charge_enabled, shipped off), so
-- every epoch records it and turning it on never reprices settled hours.
CREATE OR REPLACE FUNCTION volume_billing_capture_config() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; settings jsonb;
BEGIN
 k := CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END;
 IF k NOT IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros',
  'billing.worker_storage_charge_enabled') THEN RETURN NULL; END IF;
 IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('volume-billing-config'));
 SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO settings FROM app_config
 WHERE key IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros',
  'billing.worker_storage_charge_enabled');
 INSERT INTO volume_billing_config_epochs(effective_at,settings)
 VALUES(date_trunc('milliseconds',clock_timestamp()),settings);
 RETURN NULL;
END $$;
--> statement-breakpoint
-- Only the columns billing reads: a re-measure that finds the same bytes
-- stamps measured_at and must not run the interval bookkeeping.
DROP TRIGGER IF EXISTS volume_billing_worker_storage_transition ON worker_storage_usage;--> statement-breakpoint
CREATE TRIGGER volume_billing_worker_storage_transition
 AFTER INSERT OR DELETE OR UPDATE OF stored_bytes, gone_at, org_id ON worker_storage_usage
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_resource();
