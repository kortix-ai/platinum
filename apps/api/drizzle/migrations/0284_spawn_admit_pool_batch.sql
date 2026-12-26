-- One org's queued admissions in ONE statement (flags.create_admit_setwise, spawnInflightGate.ts admitBatcher).
--
-- flags.create_gate_batch sends an org's queued admissions as one transaction of N sandbox_spawn_admit_pool
-- statements: BEGIN, N statements that each take the org's lock and count the org again, COMMIT. A transaction
-- holds its connection to itself from BEGIN to COMMIT, so the batch waits for a connection no other transaction
-- holds, among the same request pool the burst's reservations and spawn transactions are using.
--
-- This function answers what those N statements answer, one after the other, in one statement: it takes the lock
-- once, counts the org once (the same statement as sandbox_spawn_check_pool, 0262), and then judges each item in
-- order against running totals that grow by every item admitted ahead of it: the in-flight cap first, then the cpu,
-- RAM and disk pool, with the refusal and the columns sandbox_spawn_admit_pool returns. Each admitted item's
-- admission row is inserted, all in one INSERT, as each sequential statement inserts its own. The caller sends it as
-- one autocommit statement, so it needs no connection of its own.
--
-- Equal to the sequential statements because, under the lock, only the batch's own rows change what the next one
-- counts: each admitted item adds one admission (expires_at = now() + p_ttl_s, so it counts while the batch runs) and
-- its cpu/RAM/disk to the sums, and a refused item adds nothing. Expired admissions are deleted once, as each
-- sequential statement deletes them (they are never counted). A commit by another transaction between two
-- sequential statements (a create swapping its admission for its sandbox) is a commit before or after this one.
--
-- The count below must stay the statement sandbox_spawn_check_pool runs: spawnAdmitPoolBatch.test.ts compares them.
CREATE OR REPLACE FUNCTION sandbox_spawn_admit_pool_batch(
  p_org text, p_ttl_s integer, p_ids text[], p_caps integer[],
  p_cpu integer[], p_ram_mb integer[], p_disk_gb integer[],
  p_max_cpu bigint[], p_max_ram_mb bigint[], p_max_disk_gb bigint[])
RETURNS TABLE (ord integer, admitted boolean, inflight integer, resource text, used bigint, cap bigint)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  n integer;
  u_cpu bigint; u_ram bigint; u_disk bigint;
  k integer := COALESCE(cardinality(p_ids), 0);
  ok boolean[] := array_fill(false, ARRAY[GREATEST(COALESCE(cardinality(p_ids), 0), 1)]);
  i integer;
BEGIN
  IF p_ttl_s IS NULL OR p_ttl_s <= 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'sandbox_spawn_admit_pool_batch: p_ttl_s must be positive';
  END IF;
  IF COALESCE(cardinality(p_caps), 0) <> k OR COALESCE(cardinality(p_cpu), 0) <> k
     OR COALESCE(cardinality(p_ram_mb), 0) <> k OR COALESCE(cardinality(p_disk_gb), 0) <> k
     OR COALESCE(cardinality(p_max_cpu), 0) <> k OR COALESCE(cardinality(p_max_ram_mb), 0) <> k
     OR COALESCE(cardinality(p_max_disk_gb), 0) <> k THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'sandbox_spawn_admit_pool_batch: arrays of different lengths';
  END IF;
  PERFORM set_config('synchronous_commit', 'off', true);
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
  DELETE FROM sandbox_spawn_admissions
   WHERE id IN (SELECT a.id FROM sandbox_spawn_admissions a
                 WHERE a.org_id = p_org AND a.expires_at <= now() FOR UPDATE SKIP LOCKED);
  FOR i IN 1..k LOOP
    ord := i - 1;
    inflight := n;
    IF n >= p_caps[i] THEN
      admitted := false; resource := 'inflight'; used := n::bigint; cap := p_caps[i]::bigint;
    ELSIF p_max_cpu[i] <= 0 OR u_cpu + p_cpu[i] > p_max_cpu[i] THEN
      admitted := false; resource := 'cpu'; used := u_cpu; cap := p_max_cpu[i];
    ELSIF p_max_ram_mb[i] <= 0 OR u_ram + p_ram_mb[i] > p_max_ram_mb[i] THEN
      admitted := false; resource := 'ram_mb'; used := u_ram; cap := p_max_ram_mb[i];
    ELSIF p_max_disk_gb[i] <= 0 OR u_disk + p_disk_gb[i] > p_max_disk_gb[i] THEN
      admitted := false; resource := 'disk_gb'; used := u_disk; cap := p_max_disk_gb[i];
    ELSE
      admitted := true; resource := NULL; used := NULL; cap := NULL;
      ok[i] := true;
      n := n + 1;
      u_cpu := u_cpu + p_cpu[i]; u_ram := u_ram + p_ram_mb[i]; u_disk := u_disk + p_disk_gb[i];
    END IF;
    RETURN NEXT;
  END LOOP;
  INSERT INTO sandbox_spawn_admissions (id, org_id, expires_at, cpu, ram_mb, disk_gb)
  SELECT p_ids[j], p_org, now() + make_interval(secs => p_ttl_s), p_cpu[j], p_ram_mb[j], p_disk_gb[j]
    FROM generate_series(1, k) AS j
   WHERE ok[j]
   ORDER BY j;
END $$;
