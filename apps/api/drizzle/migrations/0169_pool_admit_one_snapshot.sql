-- ONE SNAPSHOT FOR THE WHOLE POOL COUNT (fixes 0168).
--
-- 0168's sandbox_spawn_admit_pool summed the org's allocated sandboxes in one
-- statement and its live admissions in a second one. Under READ COMMITTED each
-- statement takes its own snapshot, and a create transaction does not take the
-- admission lock: it deletes its admission and inserts its sandbox in one
-- commit. A commit that landed between the two statements moved its resources
-- from "admission" to "sandbox", and they were counted in neither. Measured on
-- a local Postgres 16 under 4 parallel bursts and in CI (PR #2537 api-int): 11
-- creates admitted against a 10 vCPU pool, and 4 into 3 free vCPU, with the org
-- at 7 running + 2 provisioning + 1 admission = 10 when the 11th was admitted.
--
-- Now the in-flight count and the three resource sums are ONE statement, so
-- every create is seen exactly once: as its admission or as its sandbox.
CREATE OR REPLACE FUNCTION sandbox_spawn_admit_pool(
  p_id text, p_org text, p_cap integer, p_ttl_s integer,
  p_cpu integer, p_ram_mb integer, p_disk_gb integer,
  p_max_cpu bigint, p_max_ram_mb bigint, p_max_disk_gb bigint)
RETURNS TABLE (admitted boolean, inflight integer, resource text, used bigint, cap bigint)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
  u_cpu bigint; u_ram bigint; u_disk bigint;
BEGIN
  PERFORM set_config('synchronous_commit', 'off', true);
  PERFORM pg_advisory_xact_lock(hashtext('sbx-admit:' || p_org));
  DELETE FROM sandbox_spawn_admissions
   WHERE id IN (SELECT a.id FROM sandbox_spawn_admissions a
                 WHERE a.org_id = p_org AND a.expires_at <= now()
                   FOR UPDATE SKIP LOCKED);
  WITH box AS (
    SELECT s.state, s.cpu, s.ram_mb, s.disk_gb FROM sandboxes s
     WHERE s.org_id = p_org AND s.deleted_at IS NULL
       AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
  ), adm AS (
    SELECT a.cpu, a.ram_mb, a.disk_gb FROM sandbox_spawn_admissions a
     WHERE a.org_id = p_org AND a.expires_at > now()
  )
  SELECT (SELECT count(*) FROM box WHERE state IN ('provisioning', 'starting')) + (SELECT count(*) FROM adm),
         (SELECT COALESCE(sum(cpu), 0) FROM box) + (SELECT COALESCE(sum(cpu), 0) FROM adm),
         (SELECT COALESCE(sum(ram_mb), 0) FROM box) + (SELECT COALESCE(sum(ram_mb), 0) FROM adm),
         (SELECT COALESCE(sum(disk_gb), 0) FROM box) + (SELECT COALESCE(sum(disk_gb), 0) FROM adm)
    INTO n, u_cpu, u_ram, u_disk;
  IF n >= p_cap THEN
    RETURN QUERY SELECT false, n, 'inflight'::text, n::bigint, p_cap::bigint; RETURN;
  END IF;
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
