-- Browser warm pool (browsers/warmPool.ts, grant browserWarmPool, browsers.warm_pool_size).
--
-- browsers.pool_key: set while a browser waits in its org's warm pool, cleared by the create that
-- claims it (once; it never goes back). Null for every existing row and every browser a caller made:
-- a nullable column with no default is a catalog-only ADD. Expand-only. Its index over the pooled rows
-- is built CONCURRENTLY in migrations/2026-12-05-browsers-warm-pool-index.sql, after this lane.
-- browsers is regional.
--
-- An org's pooled browsers do not count against its resource pool until a create claims one (the
-- claim checks the pool has room for it, as a create would): sandbox_spawn_check_pool, as 0185 wrote it,
-- with one more predicate. orgPool.ts orgPoolUsage reads the same way.
--
-- Numbered 0239 behind main's 0238 (durable snapshots), stamped after it: renumber and restamp if another lands first.
ALTER TABLE "browsers" ADD COLUMN IF NOT EXISTS "pool_key" text;--> statement-breakpoint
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
       -- A warm-pool browser (browsers/warmPool.ts) is platform inventory until a create claims it.
       AND (s.metadata->>'pool') IS DISTINCT FROM 'true'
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
