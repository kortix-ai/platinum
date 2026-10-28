-- Scratch disks (PTXP v2 P1, docs/internal/ptxp-v2.md §2-§3, §8 row C).
--
-- A root-volume sandbox created with scratch_gb gets a sparse file on its
-- host's data root, attached as a second disk and mounted at /scratch: the
-- place for caches, package stores, node_modules, build output, Docker and
-- dev databases, so the saved volumes hold only what cannot be rebuilt. It is
-- never versioned or replicated; one row per sandbox records where it lives
-- and what it is billed on (allocated bytes rounded up to a whole GiB,
-- refreshed at most every 15 minutes unless it moves by 10%; scratchDisk.ts).
--
-- Billing reuses the volume meter: the row's transitions open and close a
-- volume_billing_intervals interval (resource_kind 'scratch', source_kind
-- 'sandbox_scratch_disks') on allocated_bytes while state = 'present', and
-- sampleVolumeBilling settles it at pricing.scratch_gb_hour_micros.
-- Additive only: a new table, two widened CHECKs, the trigger function with
-- one more source, and the epoch capture with one more key.
CREATE TABLE IF NOT EXISTS "sandbox_scratch_disks" (
	"id" text PRIMARY KEY NOT NULL,
	"org_id" text NOT NULL,
	"created_by" text,
	"size_gb" integer NOT NULL,
	"host_id" text,
	"state" text DEFAULT 'pending' NOT NULL,
	"allocated_bytes" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reported_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sandbox_scratch_disks_state_ck" CHECK ("sandbox_scratch_disks"."state" in ('pending','present','evicted','deleted')),
	CONSTRAINT "sandbox_scratch_disks_size_ck" CHECK ("sandbox_scratch_disks"."size_gb" between 1 and 400)
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sandbox_scratch_disks" ADD CONSTRAINT "sandbox_scratch_disks_org_id_bauth_organization_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."bauth_organization"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sandbox_scratch_disks_host_idx" ON "sandbox_scratch_disks" USING btree ("host_id") WHERE "sandbox_scratch_disks"."state" in ('pending','present');
--> statement-breakpoint
-- Hand-written, as in 0108, 0111, 0112 and 0114. Widen the interval CHECKs for
-- the new source.
-- The two CHECKs are re-added NOT VALID: each is a superset of the one it
-- replaces, so every existing row already satisfies it, and validating would
-- scan volume_billing_intervals under an ACCESS EXCLUSIVE lock (blocking every
-- billing write, and liable to the role's 30 s statement_timeout on a large
-- table). New and updated rows are checked as usual.
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_kind_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_kind_ck
 CHECK (resource_kind IN ('volume','volume_snapshot','scratch')) NOT VALID;--> statement-breakpoint
ALTER TABLE volume_billing_intervals DROP CONSTRAINT IF EXISTS volume_billing_intervals_source_ck;--> statement-breakpoint
ALTER TABLE volume_billing_intervals ADD CONSTRAINT volume_billing_intervals_source_ck
 CHECK (source_kind IN ('volumes','volume_snapshots','sandbox_scratch_disks')) NOT VALID;--> statement-breakpoint
-- volume_billing_record() from 0114 with ONE change: the sandbox_scratch_disks
-- source. A scratch disk bills its allocated bytes while its host holds it
-- (state 'present'); pending, evicted and deleted rows bill nothing.
-- Everything else is verbatim from 0114.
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
-- volume_billing_capture_config() from 0108 with one more key: an operator's
-- pricing.scratch_gb_hour_micros row is snapshotted into the epochs like the
-- volume prices. Without a row, settlement uses the registry default.
CREATE OR REPLACE FUNCTION volume_billing_capture_config() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; settings jsonb;
BEGIN
 k := CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END;
 IF k NOT IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros') THEN RETURN NULL; END IF;
 IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('volume-billing-config'));
 SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO settings FROM app_config
 WHERE key IN ('flags.bill_volumes','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.volume_gib_hour_micros',
  'billing.volume_snapshot_gib_hour_micros','pricing.scratch_gb_hour_micros');
 INSERT INTO volume_billing_config_epochs(effective_at,settings)
 VALUES(date_trunc('milliseconds',clock_timestamp()),settings);
 RETURN NULL;
END $$;
--> statement-breakpoint
-- Only the columns billing reads: the heartbeat stamps reported_at on every
-- report, which must not run the interval bookkeeping.
CREATE TRIGGER volume_billing_scratch_transition
 AFTER INSERT OR DELETE OR UPDATE OF state, allocated_bytes, org_id ON sandbox_scratch_disks
 FOR EACH ROW EXECUTE FUNCTION volume_billing_capture_resource();
