-- Opt-in persistent storage billing. Resource transitions, not sample ticks,
-- create intervals. Daily receipts and integer debits commit with watermarks.
ALTER TABLE snapshots ADD COLUMN billing_retained boolean NOT NULL DEFAULT false;
--> statement-breakpoint
CREATE TABLE retained_sandbox_backups (
 id text PRIMARY KEY, org_id text NOT NULL REFERENCES bauth_organization(id),
 sandbox_id text REFERENCES sandboxes(id) ON DELETE SET NULL, name text,
 bucket text NOT NULL, object_key text NOT NULL, source_key text NOT NULL, source_etag text NOT NULL,
 size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','ready','deleting','deleted','failed')),
 created_at timestamptz NOT NULL DEFAULT now(), ready_at timestamptz, deleted_at timestamptz
);
--> statement-breakpoint
CREATE UNIQUE INDEX retained_sandbox_backups_object_uq ON retained_sandbox_backups(bucket,object_key);
--> statement-breakpoint
CREATE INDEX retained_sandbox_backups_org_idx ON retained_sandbox_backups(org_id,created_at);
--> statement-breakpoint
CREATE TABLE persistent_storage_intervals (
 id bigserial PRIMARY KEY, org_id text NOT NULL REFERENCES bauth_organization(id),
 resource_id text NOT NULL, resource_kind text NOT NULL, source_kind text NOT NULL,
 capacity_bytes bigint NOT NULL CHECK (capacity_bytes >= 0), used_bytes bigint CHECK (used_bytes >= 0),
 measured_at timestamptz, measured_until timestamptz, retained_at timestamptz, started_at timestamptz NOT NULL,
 ended_at timestamptz, settled_through timestamptz NOT NULL, last_attempt_at timestamptz NOT NULL DEFAULT 'epoch',
 CHECK (ended_at IS NULL OR ended_at >= started_at)
);
--> statement-breakpoint
CREATE UNIQUE INDEX persistent_storage_intervals_open_uq ON persistent_storage_intervals(source_kind,resource_id) WHERE ended_at IS NULL;
--> statement-breakpoint
CREATE INDEX persistent_storage_intervals_pending_idx ON persistent_storage_intervals(last_attempt_at,settled_through,id);
--> statement-breakpoint
CREATE TABLE persistent_storage_config_epochs (
 id bigserial PRIMARY KEY, effective_at timestamptz NOT NULL, settings jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX persistent_storage_config_epochs_time_idx ON persistent_storage_config_epochs(effective_at,id);
--> statement-breakpoint
CREATE TABLE persistent_storage_usage (
 org_id text NOT NULL REFERENCES bauth_organization(id),
 resource_id text NOT NULL, resource_kind text NOT NULL, usage_day text NOT NULL,
 cost_numerator numeric(78,0) NOT NULL DEFAULT 0, chargeable_numerator numeric(78,0) NOT NULL DEFAULT 0,
 gib_hours numeric(38,18) NOT NULL DEFAULT 0, exact_micros numeric(38,12) NOT NULL DEFAULT 0,
 chargeable_micros numeric(38,12) NOT NULL DEFAULT 0,
 amount_micros bigint NOT NULL DEFAULT 0, debited_micros bigint NOT NULL DEFAULT 0,
 uniform boolean NOT NULL DEFAULT true, last_bytes bigint NOT NULL DEFAULT 0, last_rate numeric NOT NULL DEFAULT 0,
 started_at timestamptz NOT NULL, settled_through timestamptz NOT NULL,
 PRIMARY KEY(org_id,resource_kind,resource_id,usage_day)
);
--> statement-breakpoint
CREATE INDEX persistent_storage_usage_org_day_idx ON persistent_storage_usage(org_id,usage_day);
--> statement-breakpoint
CREATE INDEX persistent_storage_usage_day_idx ON persistent_storage_usage(usage_day);
--> statement-breakpoint
CREATE FUNCTION persistent_storage_capture_config() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text; settings jsonb;
BEGIN
 k := CASE WHEN TG_OP = 'DELETE' THEN OLD.key ELSE NEW.key END;
 IF k NOT IN ('flags.bill_persistent_storage','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.local_volume_gib_hour_micros',
  'billing.shared_volume_gib_hour_micros','billing.snapshot_retention_gib_hour_micros',
  'billing.snapshot_retention_grace_hours','billing.shared_volume_basis',
  'billing.shared_volume_measurement_max_age_seconds') THEN RETURN NULL; END IF;
 IF TG_OP = 'UPDATE' AND OLD.value IS NOT DISTINCT FROM NEW.value THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('persistent-storage-config'));
 SELECT coalesce(jsonb_object_agg(key,value),'{}'::jsonb) INTO settings FROM app_config
 WHERE key IN ('flags.bill_persistent_storage','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.local_volume_gib_hour_micros',
  'billing.shared_volume_gib_hour_micros','billing.snapshot_retention_gib_hour_micros',
  'billing.snapshot_retention_grace_hours','billing.shared_volume_basis',
  'billing.shared_volume_measurement_max_age_seconds');
 INSERT INTO persistent_storage_config_epochs(effective_at,settings)
 VALUES(date_trunc('milliseconds',clock_timestamp()),settings);
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER persistent_storage_config_epoch AFTER INSERT OR UPDATE OR DELETE ON app_config
 FOR EACH ROW EXECUTE FUNCTION persistent_storage_capture_config();
--> statement-breakpoint
INSERT INTO persistent_storage_config_epochs(effective_at,settings)
 SELECT date_trunc('milliseconds',clock_timestamp()),coalesce(jsonb_object_agg(key,value),'{}'::jsonb)
 FROM app_config WHERE key IN ('flags.bill_persistent_storage','billing.write_mode','flags.billing_enforced',
  'billing.enforce_org_allowlist','billing.local_volume_gib_hour_micros',
  'billing.shared_volume_gib_hour_micros','billing.snapshot_retention_gib_hour_micros',
  'billing.snapshot_retention_grace_hours','billing.shared_volume_basis',
  'billing.shared_volume_measurement_max_age_seconds');
--> statement-breakpoint
-- Caller holds its source row lock. This function also serves lazy enrollment
-- of existing resources on first opt-in; enrollment never back-bills history.
CREATE FUNCTION persistent_storage_record(source text, row_data jsonb, removed boolean DEFAULT false)
 RETURNS void LANGUAGE plpgsql AS $$
DECLARE rid text; org text; kind text; capacity bigint; used bigint; measured timestamptz; valid_until timestamptz; max_age numeric;
 retained timestamptz; active boolean := false; at_time timestamptz;
 existing persistent_storage_intervals%ROWTYPE; enabled boolean;
BEGIN
 rid := row_data->>'id'; at_time := date_trunc('milliseconds',clock_timestamp());
 IF source = 'volumes' THEN
  org := row_data->>'org_id'; kind := CASE WHEN row_data->>'type' = 'local' THEN 'local_volume' ELSE 'shared_volume' END;
  capacity := greatest(0,(row_data->>'size_gb')::bigint)*1073741824;
  used := greatest(0,(row_data->>'usage_bytes')::bigint);
  measured := CASE WHEN row_data->>'driver' = 'juicefs' THEN (row_data->>'usage_reconciled_at')::timestamptz ELSE (row_data->>'usage_updated_at')::timestamptz END;
  IF row_data->>'driver' = 'juicefs' AND measured IS NOT NULL THEN
   SELECT coalesce((settings->>'billing.shared_volume_measurement_max_age_seconds')::numeric,1800) INTO max_age FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1;
   valid_until := measured + make_interval(secs => max_age::double precision);
  END IF;
  active := row_data->>'state' NOT IN ('pending','deleted','failed') AND row_data->>'deleted_at' IS NULL AND row_data->>'deletion_started_at' IS NULL;
 ELSIF source = 'volume_snapshots' THEN
  org := row_data->>'org_id'; kind := 'snapshot_retention';
  capacity := CASE WHEN row_data->>'type' = 'local' THEN greatest(0,(row_data->>'size_gb')::bigint)*1073741824
                   WHEN row_data->>'driver' = 'juicefs' THEN greatest(0,(row_data->>'logical_bytes')::bigint)
                   ELSE greatest(0,(row_data->>'physical_bytes')::bigint) END;
  retained := coalesce((row_data->>'completed_at')::timestamptz,(row_data->>'created_at')::timestamptz);
  active := row_data->>'state' = 'ready' AND row_data->>'deleted_at' IS NULL;
 ELSIF source = 'snapshots' THEN
  SELECT org_id INTO org FROM sandboxes WHERE id = row_data->>'sandbox_id' AND deleted_at IS NULL;
  kind := 'snapshot_retention'; capacity := greatest(0,(row_data->>'size_bytes')::bigint);
  retained := (row_data->>'created_at')::timestamptz;
  active := coalesce((row_data->>'billing_retained')::boolean,false) AND org IS NOT NULL;
 ELSIF source = 'retained_sandbox_backups' THEN
  org := row_data->>'org_id'; kind := 'backup_retention'; capacity := greatest(0,(row_data->>'size_bytes')::bigint);
  retained := coalesce((row_data->>'ready_at')::timestamptz,(row_data->>'created_at')::timestamptz);
  active := row_data->>'state' = 'ready' AND row_data->>'deleted_at' IS NULL;
 ELSE RAISE EXCEPTION 'unsupported persistent storage source %',source; END IF;
 SELECT * INTO existing FROM persistent_storage_intervals WHERE source_kind=source AND resource_id=rid AND ended_at IS NULL FOR UPDATE;
 IF existing.id IS NOT NULL AND NOT removed AND active AND
  ROW(existing.org_id,existing.resource_kind,existing.capacity_bytes,existing.used_bytes,existing.measured_at,existing.retained_at)
  IS NOT DISTINCT FROM ROW(org,kind,capacity,used,measured,retained) THEN RETURN; END IF;
 -- Same-sized, overlapping observations extend known coverage without a new
 -- transition. A stale gap opens a new interval and is never filled backwards.
 IF existing.id IS NOT NULL AND NOT removed AND active
  AND ROW(existing.org_id,existing.resource_kind,existing.capacity_bytes,existing.used_bytes,existing.retained_at)
   IS NOT DISTINCT FROM ROW(org,kind,capacity,used,retained)
  AND measured IS NOT NULL AND existing.measured_at IS NOT NULL
  AND (existing.measured_until IS NULL OR measured <= existing.measured_until) THEN
   UPDATE persistent_storage_intervals SET measured_until=valid_until WHERE id=existing.id;
   RETURN;
 END IF;
 IF existing.id IS NOT NULL THEN
  UPDATE persistent_storage_intervals SET ended_at=greatest(at_time,started_at) WHERE id=existing.id;
 END IF;
 SELECT coalesce((settings->>'flags.bill_persistent_storage')::boolean,false)
        AND coalesce(settings->>'billing.write_mode','events') <> 'disabled' INTO enabled
 FROM persistent_storage_config_epochs ORDER BY id DESC LIMIT 1;
 IF NOT removed AND active AND enabled THEN
  INSERT INTO persistent_storage_intervals(org_id,resource_id,resource_kind,source_kind,capacity_bytes,used_bytes,measured_at,measured_until,retained_at,started_at,settled_through)
  VALUES(org,rid,kind,source,capacity,used,measured,valid_until,retained,at_time,at_time);
 END IF;
END $$;
--> statement-breakpoint
CREATE FUNCTION persistent_storage_capture_resource() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM persistent_storage_record(TG_TABLE_NAME,CASE WHEN TG_OP='DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END,TG_OP='DELETE');
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER persistent_storage_volume_transition AFTER INSERT OR UPDATE OR DELETE ON volumes FOR EACH ROW EXECUTE FUNCTION persistent_storage_capture_resource();
--> statement-breakpoint
CREATE TRIGGER persistent_storage_volume_snapshot_transition AFTER INSERT OR UPDATE OR DELETE ON volume_snapshots FOR EACH ROW EXECUTE FUNCTION persistent_storage_capture_resource();
--> statement-breakpoint
CREATE TRIGGER persistent_storage_snapshot_transition AFTER INSERT OR UPDATE OR DELETE ON snapshots FOR EACH ROW EXECUTE FUNCTION persistent_storage_capture_resource();
--> statement-breakpoint
CREATE TRIGGER persistent_storage_retained_backup_transition AFTER INSERT OR UPDATE OR DELETE ON retained_sandbox_backups FOR EACH ROW EXECUTE FUNCTION persistent_storage_capture_resource();

--> statement-breakpoint
CREATE FUNCTION persistent_storage_stop_sandbox_snapshots() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL THEN
  UPDATE persistent_storage_intervals SET ended_at=greatest(started_at,date_trunc('milliseconds',clock_timestamp()))
  WHERE source_kind='snapshots' AND ended_at IS NULL AND resource_id IN (SELECT id FROM snapshots WHERE sandbox_id=NEW.id);
 END IF;
 RETURN NULL;
END $$;
--> statement-breakpoint
CREATE TRIGGER persistent_storage_sandbox_deleted AFTER UPDATE OF deleted_at ON sandboxes FOR EACH ROW EXECUTE FUNCTION persistent_storage_stop_sandbox_snapshots();
