CREATE TABLE IF NOT EXISTS "capacity_samples" (
	"ts" timestamp with time zone NOT NULL,
	"region" text NOT NULL,
	"pool" text NOT NULL,
	"org_id" text NOT NULL,
	"sandboxes" integer NOT NULL,
	"cpu" integer NOT NULL,
	"ram_mb" bigint NOT NULL,
	"disk_gb" integer NOT NULL,
	CONSTRAINT "capacity_samples_ts_region_pool_org_id_pk" PRIMARY KEY("ts","region","pool","org_id")
);
--> statement-breakpoint
ALTER TABLE "sandbox_spawn_admissions" ADD COLUMN "cpu" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_spawn_admissions" ADD COLUMN "ram_mb" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandbox_spawn_admissions" ADD COLUMN "disk_gb" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "capacity_samples_org_ts_idx" ON "capacity_samples" USING btree ("org_id","ts");--> statement-breakpoint
-- THE ORG POOL, ADMITTED ATOMICALLY. sandbox_spawn_admit (0142) admits a create
-- against the in-flight cap when the create skips the per-org spawn lock. The
-- aggregate CPU/RAM/disk pool was still counted inside the create transaction,
-- which is only race-free under that lock, so the lock was skipped only for orgs
-- whose pool was unlimited. There are no unlimited orgs any more (config.ts
-- orgPoolLimits), so this function admits both in one statement: lock the org's
-- admission key, count in-flight sandboxes and unexpired admissions, sum the
-- resources of its allocated sandboxes and unexpired admissions, and record one
-- more admission WITH ITS RESOURCES when every cap holds. The create's own
-- transaction deletes the admission in the commit that inserts the sandbox, so
-- the resources pass from one row to the other with no gap and no double count.
--
-- "Allocated" is the same state set the in-transaction poolViolation counts:
-- every live state except failed-start, archived, archiving, stopped, deleted.
-- A cap of 0 or less refuses: Platinum has no unlimited pool, and a caller that
-- passes one has a bug that must not become an unlimited org.
CREATE OR REPLACE FUNCTION sandbox_spawn_admit_pool(
  p_id text, p_org text, p_cap integer, p_ttl_s integer,
  p_cpu integer, p_ram_mb integer, p_disk_gb integer,
  p_max_cpu bigint, p_max_ram_mb bigint, p_max_disk_gb bigint)
RETURNS TABLE (admitted boolean, inflight integer, resource text, used bigint, cap bigint)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
  u_cpu bigint; u_ram bigint; u_disk bigint;
  a_cpu bigint; a_ram bigint; a_disk bigint;
BEGIN
  PERFORM set_config('synchronous_commit', 'off', true);
  PERFORM pg_advisory_xact_lock(hashtext('sbx-admit:' || p_org));
  DELETE FROM sandbox_spawn_admissions
   WHERE id IN (SELECT a.id FROM sandbox_spawn_admissions a
                 WHERE a.org_id = p_org AND a.expires_at <= now()
                   FOR UPDATE SKIP LOCKED);
  SELECT (SELECT count(*) FROM sandboxes s
           WHERE s.org_id = p_org AND s.deleted_at IS NULL
             AND s.state IN ('provisioning', 'starting'))
       + (SELECT count(*) FROM sandbox_spawn_admissions a
           WHERE a.org_id = p_org AND a.expires_at > now())
    INTO n;
  IF n >= p_cap THEN
    RETURN QUERY SELECT false, n, 'inflight'::text, n::bigint, p_cap::bigint;
    RETURN;
  END IF;
  SELECT COALESCE(sum(s.cpu), 0), COALESCE(sum(s.ram_mb), 0), COALESCE(sum(s.disk_gb), 0)
    INTO u_cpu, u_ram, u_disk
    FROM sandboxes s
   WHERE s.org_id = p_org AND s.deleted_at IS NULL
     AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted');
  SELECT COALESCE(sum(a.cpu), 0), COALESCE(sum(a.ram_mb), 0), COALESCE(sum(a.disk_gb), 0)
    INTO a_cpu, a_ram, a_disk
    FROM sandbox_spawn_admissions a
   WHERE a.org_id = p_org AND a.expires_at > now();
  u_cpu := u_cpu + a_cpu; u_ram := u_ram + a_ram; u_disk := u_disk + a_disk;
  IF p_max_cpu <= 0 OR u_cpu + p_cpu > p_max_cpu THEN
    RETURN QUERY SELECT false, n, 'cpu'::text, u_cpu, p_max_cpu; RETURN;
  END IF;
  IF p_max_ram_mb <= 0 OR u_ram + p_ram_mb > p_max_ram_mb THEN
    RETURN QUERY SELECT false, n, 'ram_mb'::text, u_ram, p_max_ram_mb; RETURN;
  END IF;
  IF p_max_disk_gb <= 0 OR u_disk + p_disk_gb > p_max_disk_gb THEN
    RETURN QUERY SELECT false, n, 'disk_gb'::text, u_disk, p_max_disk_gb; RETURN;
  END IF;
  INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at, cpu, ram_mb, disk_gb)
       VALUES (p_id, p_org, now() + make_interval(secs => p_ttl_s), p_cpu, p_ram_mb, p_disk_gb);
  RETURN QUERY SELECT true, n, NULL::text, NULL::bigint, NULL::bigint;
END $$;
--> statement-breakpoint
-- NO STORED POOL MAY READ AS UNLIMITED. Before this release a 0 in
-- limits.tiers[*].maxTotal* or limits.org_overrides[*].maxTotal* meant
-- "unlimited" (prod 2026-11-02: enterprise, ultra and VULCAN). The resolver now
-- skips a non-positive value (config.ts orgPoolLimits) and the write paths
-- refuse one. This rewrites the stored ones.
--
-- A tier's 0 is REPLACED with that tier's finite registry value, never deleted:
-- migrations run before the blue-green rollout, and the control plane still
-- serving reads a missing tier field as the small global default (prod: 4 vCPU
-- / 8 GB), which would cap every enterprise org to almost nothing until the new
-- build takes over. Old and new code read the same replaced number. A 0 on a
-- tier the registry does not know is removed (both builds then fall back to the
-- global default). An org override's 0 is removed: the org inherits its tier.
-- An entry left empty stays an empty object: a null entry would fail the load
-- validator, which drops the WHOLE key and every org's limits with it.
UPDATE app_config c
   SET value = (
         SELECT COALESCE(jsonb_object_agg(e.key,
                  CASE WHEN jsonb_typeof(e.value) = 'object' THEN COALESCE((
                    SELECT jsonb_object_agg(f.key,
                             CASE WHEN f.key IN ('maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb')
                                   AND (jsonb_typeof(f.value) <> 'number' OR (f.value #>> '{}')::numeric <= 0)
                                  THEN '{"enterprise":{"maxTotalCpu":512,"maxTotalRamMb":1048576,"maxTotalDiskGb":16000},
                                         "ultra":{"maxTotalCpu":1024,"maxTotalRamMb":2097152,"maxTotalDiskGb":32000}}'::jsonb -> e.key -> f.key
                                  ELSE f.value END)
                      FROM jsonb_each(e.value) f
                     WHERE NOT (f.key IN ('maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb')
                                AND (jsonb_typeof(f.value) <> 'number' OR (f.value #>> '{}')::numeric <= 0)
                                AND (c.key = 'limits.org_overrides'
                                     OR NOT ('{"enterprise":1,"ultra":1}'::jsonb ? e.key)))
                  ), '{}'::jsonb) ELSE e.value END), '{}'::jsonb)
           FROM jsonb_each(c.value) e),
       updated_by = 'migration-0168',
       updated_at = now()
 WHERE c.key IN ('limits.tiers', 'limits.org_overrides')
   AND jsonb_typeof(c.value) = 'object'
   AND EXISTS (
         SELECT 1 FROM jsonb_each(c.value) e, jsonb_each(CASE WHEN jsonb_typeof(e.value) = 'object' THEN e.value ELSE '{}'::jsonb END) f
          WHERE f.key IN ('maxTotalCpu', 'maxTotalRamMb', 'maxTotalDiskGb')
            AND (jsonb_typeof(f.value) <> 'number' OR (f.value #>> '{}')::numeric <= 0));
