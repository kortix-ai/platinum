-- Burst RAM (limits.org_overrides[org].sandboxBurstRamMb, config.ts sandboxBurstRamMbFor).
--
-- sandboxes.burst_ram_mb: the MiB of RAM a granted org's create gave its guest above the ram_mb it asked for.
-- NULL for every existing row and every other sandbox: a nullable column with no default is a catalog-only ADD.
-- Expand-only. ram_mb keeps what the create asked for and is what billing reads; the host and the org's pool
-- count the guest's RAM, GREATEST(ram_mb, COALESCE(burst_ram_mb, 0)) (scheduler.ts GUEST_RAM_SQL).
--
-- The org pool admission counts it the same way: sandbox_spawn_check_pool as 0239 wrote it, plus the burst rows'
-- RAM above what they asked for. The box scan is unchanged, so it stays an index-only read of
-- sandboxes_admit_pool_idx; the extra is read from the partial index of burst rows alone
-- (migrations/2026-12-16-sandboxes-burst-ram-index.sql), so an org without a burst reads no more than before.
-- Every count stays one statement (0169).
ALTER TABLE "sandboxes" ADD COLUMN IF NOT EXISTS "burst_ram_mb" integer;--> statement-breakpoint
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
  ), burst AS (
    -- The guest RAM of the same rows above the ram_mb they asked for (sandboxes.burst_ram_mb).
    SELECT COALESCE(sum(GREATEST(s.burst_ram_mb - s.ram_mb, 0)), 0) AS extra FROM sandboxes s
     WHERE s.org_id = p_org AND s.burst_ram_mb IS NOT NULL AND s.deleted_at IS NULL
       AND s.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       AND (s.metadata->>'pool') IS DISTINCT FROM 'true'
  ), adm AS (
    SELECT a.cpu, a.ram_mb, a.disk_gb FROM sandbox_spawn_admissions a
     WHERE a.org_id = p_org AND a.expires_at > now()
  )
  SELECT (SELECT count(*) FROM box WHERE state IN ('provisioning', 'starting')) + (SELECT count(*) FROM adm),
         (SELECT COALESCE(sum(cpu), 0) FROM box) + (SELECT COALESCE(sum(cpu), 0) FROM adm),
         (SELECT COALESCE(sum(ram_mb), 0) FROM box) + (SELECT extra FROM burst) + (SELECT COALESCE(sum(ram_mb), 0) FROM adm),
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
