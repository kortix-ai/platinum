-- Terminal plain creates keep the org admission lock until their sandbox and
-- host booking commit. Legacy admits use the SAME checker and lock, but still
-- publish their short-lived admission before entering the spawn transaction.
-- The checker deliberately does not change synchronous_commit or insert an
-- admission: a terminal sandbox is counted once by its committed row.
--
-- VOLATILE takes a fresh snapshot AFTER the advisory lock. All sandbox and
-- admission counts MUST remain one statement (0169): a legacy spawn can replace
-- its admission with a sandbox without holding this lock. Two sums could miss
-- that transition completely, even while a terminal create holds the lock.
CREATE OR REPLACE FUNCTION sandbox_spawn_check_pool(
  p_org text, p_cap integer,
  p_cpu integer, p_ram_mb integer, p_disk_gb integer,
  p_max_cpu bigint, p_max_ram_mb bigint, p_max_disk_gb bigint)
RETURNS TABLE (admitted boolean, inflight integer, resource text, used bigint, cap bigint)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
  u_cpu bigint; u_ram bigint; u_disk bigint;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('sbx-admit:' || p_org));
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
  RETURN QUERY SELECT true, n, NULL::text, NULL::bigint, NULL::bigint;
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION sandbox_spawn_admit_pool(
  p_id text, p_org text, p_cap integer, p_ttl_s integer,
  p_cpu integer, p_ram_mb integer, p_disk_gb integer,
  p_max_cpu bigint, p_max_ram_mb bigint, p_max_disk_gb bigint)
RETURNS TABLE (admitted boolean, inflight integer, resource text, used bigint, cap bigint)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE r record;
BEGIN
  PERFORM set_config('synchronous_commit', 'off', true);
  SELECT * INTO r FROM sandbox_spawn_check_pool(p_org, p_cap, p_cpu, p_ram_mb, p_disk_gb,
    p_max_cpu, p_max_ram_mb, p_max_disk_gb);
  DELETE FROM sandbox_spawn_admissions
   WHERE id IN (SELECT a.id FROM sandbox_spawn_admissions a
                 WHERE a.org_id = p_org AND a.expires_at <= now() FOR UPDATE SKIP LOCKED);
  IF r.admitted THEN
    INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at, cpu, ram_mb, disk_gb)
      VALUES (p_id, p_org, now() + make_interval(secs => p_ttl_s), p_cpu, p_ram_mb, p_disk_gb);
  END IF;
  RETURN QUERY SELECT r.admitted, r.inflight, r.resource, r.used, r.cap;
END $$;
--> statement-breakpoint

-- Only this wrapper classifies admission SQL errors for the confirmed-rollback
-- legacy fallback. Write failures downstream must never be mistaken for them.
CREATE OR REPLACE FUNCTION sandbox_spawn_terminal_check(
  p_org text, p_cap integer, p_cpu integer, p_ram_mb integer, p_disk_gb integer,
  p_max_cpu bigint, p_max_ram_mb bigint, p_max_disk_gb bigint)
RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE r record;
BEGIN
  BEGIN
    SELECT * INTO r FROM sandbox_spawn_check_pool(p_org, p_cap, p_cpu, p_ram_mb, p_disk_gb,
      p_max_cpu, p_max_ram_mb, p_max_disk_gb);
  EXCEPTION WHEN OTHERS THEN
    -- Preserve retryable SQLSTATEs instead of downgrading lock conflicts.
    IF SQLSTATE IN ('40001', '40P01') THEN RAISE; END IF;
    RAISE EXCEPTION USING ERRCODE = 'PTA01', MESSAGE = 'terminal admission failed', DETAIL = SQLERRM;
  END;
  IF NOT r.admitted THEN
    RAISE EXCEPTION USING ERRCODE = 'PTA02', MESSAGE = 'terminal admission refused', DETAIL = row_to_json(r)::text;
  END IF;
  PERFORM set_config('pt.spawn_host', '', true);
END $$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION sandbox_spawn_terminal_host()
RETURNS void LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF nullif(current_setting('pt.spawn_host', true), '') IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = 'PTA03', MESSAGE = 'terminal create has no capacity';
  END IF;
END $$;
