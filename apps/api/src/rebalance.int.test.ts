// Every query the rebalance pass issues must EXECUTE against real Postgres.
//
// rebalance.test.ts covers the control law as a pure function, which is the
// subtle half — but a pure test cannot see a column that does not exist. This
// file exists because the first draft of the movable-sandbox query ordered by
// `updated_at`, a column `sandboxes` does not have. Every unit test passed. On
// prod it would have thrown on the first reconcile cycle, ten seconds after
// deploy, inside a pass that also does capacity, billing and failover.
//
// That is the same failure alert-cron shipped in July (`ram_total_mb * ${0.8}`
// binding a float against an integer column): green unit tests, broken query.
// The lesson taken there applies here — the SQL gets exercised for real.
//
// Fixtures are scoped to this suite's own host IDs, so nothing depends on what
// else happens to be in the dev database.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, makeTemplate, makeSandbox, cleanupOrg } from './test/factories';
import { REBALANCE_MIGRATIONS_PER_CYCLE, REBALANCE_COOLDOWN_SEC, REBALANCE_EPISODE_SEC } from './rebalance';
import { rebalanceCandidates } from './reconciler';

let pg: ReturnType<typeof postgres> | null = null;
let orgId = '';
let tplId = '';
const FULL = 'host_rebal_full_test';
const EMPTY = 'host_rebal_empty_test';

// A host that reports disk exactly the way a real heartbeat does.
async function seedHost(p: any, id: string, usedPct: number, extra: Record<string, unknown> = {}) {
  const total = 1_000_000_000_000;
  const avail = Math.round(total * (1 - usedPct / 100));
  await p`INSERT INTO hosts (id, region, zone, public_ip, state, cpu_total, ram_total_mb, disk_total_gb,
                             family, last_heartbeat, created_at, metadata)
          VALUES (${id}, 'test-dc', 'tz', '203.0.113.98', 'ready', 8, 16384, 1000,
                  'test-family-test-dc', now(), now(),
                  ${p.json({ diskUsage: { fsTotalBytes: total, fsAvailBytes: avail }, ...extra })})
          ON CONFLICT (id) DO UPDATE SET metadata = EXCLUDED.metadata, last_heartbeat = now(), state = 'ready'`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  orgId = await makeOrg(pg as any);
  tplId = await makeTemplate(pg as any, {});
  await seedHost(pg, FULL, 80);
  await seedHost(pg, EMPTY, 30);
});

afterAll(async () => {
  if (!pg) return;
  await pg!`DELETE FROM host_events WHERE host_id IN (${FULL}, ${EMPTY})`;
  await pg!`DELETE FROM sandboxes  WHERE host_id IN (${FULL}, ${EMPTY})`;
  if (orgId) await cleanupOrg(pg as any, orgId);
  await pg!`DELETE FROM hosts WHERE id IN (${FULL}, ${EMPTY})`;
  await pg.end();
});

describe('the movable-sandbox query', () => {
  // Verbatim from rebalanceFleet() — if that query changes and this is not
  // updated, the copy here still proves the SHAPE is executable, and the
  // selection assertions below prove the FILTER is right.
  const movableSql = (p: any, hostId: string, limit: number) => p`
    SELECT id FROM sandboxes
     WHERE host_id = ${hostId} AND state = 'stopped' AND deleted_at IS NULL
       AND (metadata->>'pool') IS NULL AND org_id <> 'org_pool_warm_internal'
       AND snap_refs_rootfs_key IS NOT NULL AND snap_refs_mem_key IS NOT NULL
     ORDER BY COALESCE(last_activity_at, stopped_at, created_at) ASC
     LIMIT ${limit}`;

  dbTest('executes — every column and the ORDER BY actually exist', async () => {
    // The regression this file was written for. `ORDER BY updated_at` passed
    // every unit test and would have thrown here: column does not exist.
    const rows = await movableSql(pg, FULL, REBALANCE_MIGRATIONS_PER_CYCLE);
    expect(Array.isArray(rows)).toBe(true);
  });

  dbTest('selects ONLY stopped sandboxes that have both S3 snapshot refs', async () => {
    // Each excluded row is excluded for a concrete production reason.
    const mk = async (state: string, opts: { snaps?: boolean; pool?: boolean } = {}) => {
      const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state });
      if (opts.snaps !== false) {
        await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = 'vms/x/rootfs.manifest',
                                      snap_refs_mem_key    = 'vms/x/memory.manifest' WHERE id = ${id}`;
      }
      if (opts.pool) await pg!`UPDATE sandboxes SET metadata = '{"pool":"warm"}'::jsonb WHERE id = ${id}`;
      return id;
    };

    const movable  = await mk('stopped');                      // the only one that may move
    const running  = await mk('running');                      // a live VM with a connected user
    const noSnaps  = await mk('stopped', { snaps: false });     // local rootfs only — cannot be reconstituted
    const pooled   = await mk('stopped', { pool: true });       // fleet infrastructure, recreate in place
    const deleted  = await mk('stopped');
    await pg!`UPDATE sandboxes SET deleted_at = now() WHERE id = ${deleted}`;

    const ids = (await movableSql(pg, FULL, 50)).map((r: any) => r.id);
    expect(ids).toContain(movable);
    expect(ids).not.toContain(running);
    expect(ids).not.toContain(noSnaps);
    expect(ids).not.toContain(pooled);
    expect(ids).not.toContain(deleted);
  });

  dbTest('returns the COLDEST sandboxes first, and respects the per-cycle limit', async () => {
    // Ordering is a safety property, not a nicety: the least recently used
    // sandbox is the one least likely to be resumed mid-migration.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
      await pg!`UPDATE sandboxes
                  SET snap_refs_rootfs_key = 'vms/x/rootfs.manifest',
                      snap_refs_mem_key    = 'vms/x/memory.manifest',
                      last_activity_at     = now() - make_interval(hours => ${10 - i})
                WHERE id = ${id}`;
      ids.push(id);   // ids[0] is the coldest (10h idle) … ids[3] the warmest (7h)
    }
    const got = (await movableSql(pg, FULL, REBALANCE_MIGRATIONS_PER_CYCLE)).map((r: any) => r.id);
    expect(got.length).toBe(REBALANCE_MIGRATIONS_PER_CYCLE);
    expect(got).toEqual([ids[0], ids[1]]);
  });

  dbTest('a sandbox that never reported activity still sorts (COALESCE chain works)', async () => {
    // last_activity_at is nullable; a NULL must not drop the row or sort it
    // unpredictably. Without the COALESCE, NULLS sort last in Postgres ASC and
    // a never-used sandbox would be the last thing ever moved.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
    await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = 'r', snap_refs_mem_key = 'm',
                                  last_activity_at = NULL, stopped_at = NULL WHERE id = ${id}`;
    const got = (await movableSql(pg, FULL, 5)).map((r: any) => r.id);
    expect(got).toContain(id);
  });
});

describe('rebalanceCandidates', () => {
  // A move fills the receiver's chunk cache; a box archived hours later then
  // leaves that host anyway. Prod node-1: 97 of 174 moved boxes were archived
  // ~11 h after the move. And a box whose move fails must not be retried first
  // every cycle (two boxes fetched 16 times each).
  dbTest('skips boxes near their auto-archive deadline and boxes whose move failed', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    const mk = async (autoArchiveDays: number, stoppedDaysAgo: number) => {
      const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
      await pg!`UPDATE sandboxes
                  SET snap_refs_rootfs_key = 'vms/x/generations/g/rootfs.manifest',
                      snap_refs_mem_key = 'vms/x/generations/g/memory.manifest',
                      snap_refs_descriptor_key = 'vms/x/generations/g/resume-v2.json',
                      snap_refs_sidecar_key = 'vms/x/generations/g/sidecar.tar',
                      snap_refs_bucket = 'b', snap_refs_descriptor_etag = 'e', snap_refs_generation = 'g',
                      auto_archive_days = ${autoArchiveDays},
                      stopped_at = now() - make_interval(days => ${stoppedDaysAgo}),
                      last_activity_at = now() - make_interval(days => ${stoppedDaysAgo})
                WHERE id = ${id}`;
      return id;
    };
    const nearArchive = await mk(1, 0);    // archives within the day
    const pastDeadline = await mk(7, 8);   // the archive sweep owns it now
    const farFromArchive = await mk(7, 2); // five days left
    const neverArchives = await mk(0, 30); // auto_archive_days = 0 opts out
    const failedBefore = await mk(7, 3);

    const ids = (await rebalanceCandidates(FULL, 50, [failedBefore])).map((r) => r.id);
    expect(ids).not.toContain(nearArchive);
    expect(ids).not.toContain(pastDeadline);
    expect(ids).not.toContain(failedBefore);
    expect(ids).toEqual([neverArchives, farFromArchive]); // still coldest first

    expect((await rebalanceCandidates(FULL, 50)).map((r) => r.id)).toContain(failedBefore);
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
  });
});

describe('the fleet-gradient query', () => {
  const gradientSql = (p: any) => p`
    SELECT h.id, h.public_ip, h.family, h.region,
           COALESCE((1 - (h.metadata->'diskUsage'->>'fsAvailBytes')::float
                        / NULLIF((h.metadata->'diskUsage'->>'fsTotalBytes')::float, 0)) * 100, 0) AS disk_pct
      FROM hosts h
     WHERE h.state = 'ready'
       AND (h.metadata->>'cordoned') IS DISTINCT FROM 'true'
       AND h.last_heartbeat > NOW() - INTERVAL '30 seconds'
       AND (h.metadata->'diskUsage'->>'fsTotalBytes') IS NOT NULL`;

  dbTest('executes and computes disk percent correctly', async () => {
    const rows = await gradientSql(pg);
    const byId = Object.fromEntries(rows.map((r: any) => [r.id, Math.round(Number(r.disk_pct))]));
    expect(byId[FULL]).toBe(80);
    expect(byId[EMPTY]).toBe(30);
  });

  dbTest('excludes a CORDONED host from both ends', async () => {
    // A cordoned host must not receive load — that is what cordon means — and
    // pulling from it belongs to the drain pass. Getting this wrong would move
    // sandboxes ONTO a host with a dying CPU.
    await seedHost(pg, EMPTY, 30, { cordoned: 'true', cordonReason: 'host_reset' });
    const ids = (await gradientSql(pg)).map((r: any) => r.id);
    expect(ids).not.toContain(EMPTY);
    await seedHost(pg, EMPTY, 30);   // restore
    expect((await gradientSql(pg)).map((r: any) => r.id)).toContain(EMPTY);
  });

  dbTest('excludes a host whose heartbeat has aged out', async () => {
    // A silent host may already be gone; migrating onto it strands the sandbox.
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '5 minutes' WHERE id = ${EMPTY}`;
    expect((await gradientSql(pg)).map((r: any) => r.id)).not.toContain(EMPTY);
    await pg!`UPDATE hosts SET last_heartbeat = now() WHERE id = ${EMPTY}`;
  });

  dbTest('excludes a host that has never reported disk', async () => {
    // Rather than COALESCEing it to 0 and treating a host we know nothing about
    // as the emptiest one in the fleet.
    await pg!`UPDATE hosts SET metadata = '{"volChunkV":3}'::jsonb WHERE id = ${EMPTY}`;
    expect((await gradientSql(pg)).map((r: any) => r.id)).not.toContain(EMPTY);
    await seedHost(pg, EMPTY, 30);
  });
});

describe('the guard queries', () => {
  // A host stays state='draining' from the moment it is condemned until an
  // operator removes it. node-2 sat there awaiting an RMA after its 5th
  // unplanned reboot (2026-08-04). Gating on the mere EXISTENCE of a draining
  // host would have disabled rebalancing for that whole period — exactly when
  // the surviving hosts are absorbing its load and most need levelling.
  const drainSql = (p: any) => p`
    SELECT 1 FROM hosts h
     WHERE h.state = 'draining'
       AND EXISTS (
         SELECT 1 FROM sandboxes s
          WHERE s.host_id = h.id AND s.state = 'stopped' AND s.deleted_at IS NULL
            AND (s.metadata->>'pool') IS NULL AND s.org_id <> 'org_pool_warm_internal'
            AND s.snap_refs_rootfs_key IS NOT NULL AND s.snap_refs_mem_key IS NOT NULL)
     LIMIT 1`;

  dbTest('defers while a drain still has sandboxes to evacuate', async () => {
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    await pg!`UPDATE hosts SET state = 'draining' WHERE id = ${FULL}`;
    const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
    await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = 'r', snap_refs_mem_key = 'm' WHERE id = ${id}`;
    expect((await drainSql(pg!)).length).toBe(1);       // work pending → rebalance stands down
  });

  // A disk-cordoned host cannot receive and cannot wait out a drain (node-6 on
  // the 90 % floor while node-5 drained for hours, 2026-09-16): it keeps the
  // gradient running even while a drain has work.
  const cordonedSourceSql = (p: any) => p`
    SELECT 1 FROM hosts h
     WHERE h.state = 'ready' AND (h.metadata->>'cordoned') = 'true'
       AND (h.metadata->>'cordonReason') = 'disk_pressure'
     LIMIT 1`;

  dbTest('a host cordoned for disk_pressure overrides the drain gate; any other cordon does not', async () => {
    await pg!`UPDATE hosts SET metadata = metadata || '{"cordoned": true, "cordonReason": "disk_pressure"}'::jsonb WHERE id = ${EMPTY}`;
    expect((await cordonedSourceSql(pg!)).length).toBe(1);
    await pg!`UPDATE hosts SET metadata = metadata || '{"cordoned": true, "cordonReason": "slow_boot"}'::jsonb WHERE id = ${EMPTY}`;
    expect((await cordonedSourceSql(pg!)).length).toBe(0);
    await pg!`UPDATE hosts SET metadata = metadata - 'cordoned' - 'cordonReason' WHERE id = ${EMPTY}`;
    expect((await cordonedSourceSql(pg!)).length).toBe(0);
  });

  dbTest('does NOT defer to a drained host parked awaiting an RMA', async () => {
    // The live case. node-2 was drained down to archived-only rows and then sat
    // in 'draining' indefinitely; rebalancing must resume.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    const archived = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'archived' });
    expect(archived).toBeTruthy();
    expect((await drainSql(pg!)).length).toBe(0);       // nothing movable left → rebalance proceeds
  });

  dbTest('an unmovable sandbox does not hold a drain open forever', async () => {
    // A disk-only VM can never migrate, so counting it as pending work would
    // block rebalancing permanently. Archiving is its evacuation path.
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    const id = await makeSandbox(pg as any, { orgId, templateId: tplId, hostId: FULL }, { state: 'stopped' });
    await pg!`UPDATE sandboxes SET snap_refs_rootfs_key = NULL, snap_refs_mem_key = NULL WHERE id = ${id}`;
    expect((await drainSql(pg!)).length).toBe(0);
    await pg!`DELETE FROM sandboxes WHERE host_id = ${FULL}`;
    await pg!`UPDATE hosts SET state = 'ready' WHERE id = ${FULL}`;
  });

  dbTest('the cooldown check executes and sees a rebalance event', async () => {
    // make_interval(secs => $1) with a JS number is exactly the kind of bind
    // that broke alert-cron; prove it round-trips.
    const fresh = await pg!`
      SELECT 1 FROM host_events
       WHERE kind = 'rebalance_migrate' AND host_id = ${FULL}
         AND ts > NOW() - make_interval(secs => ${REBALANCE_COOLDOWN_SEC}) LIMIT 1`;
    expect(fresh.length).toBe(0);

    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
             VALUES (${'he_rebal_test_' + Date.now()}, ${FULL}, 'rebalance_migrate', 'info', 'test', now())`;
    const after = await pg!`
      SELECT 1 FROM host_events
       WHERE kind = 'rebalance_migrate' AND host_id = ${FULL}
         AND ts > NOW() - make_interval(secs => ${REBALANCE_COOLDOWN_SEC}) LIMIT 1`;
    expect(after.length).toBe(1);

    // …and that an event older than the window does NOT hold the cooldown open.
    await pg!`UPDATE host_events SET ts = now() - make_interval(secs => ${REBALANCE_COOLDOWN_SEC + 60})
              WHERE host_id = ${FULL} AND kind = 'rebalance_migrate'`;
    const expired = await pg!`
      SELECT 1 FROM host_events
       WHERE kind = 'rebalance_migrate' AND host_id = ${FULL}
         AND ts > NOW() - make_interval(secs => ${REBALANCE_COOLDOWN_SEC}) LIMIT 1`;
    expect(expired.length).toBe(0);
  });

  dbTest('the episode query returns the AGE of the last rebalance, not just a flag', async () => {
    // One query drives two decisions — cooldown (age < 120s → do not move at
    // all) and episode (age < 1800s → keep going at the lower threshold). The
    // extract(epoch …) cast is new SQL and has to be exercised for real.
    const episodeSql = (p: any, windowSec: number) => p`
      SELECT extract(epoch FROM NOW() - ts) AS age_sec
        FROM host_events
       WHERE kind = 'rebalance_migrate'
         AND ts > NOW() - make_interval(secs => ${windowSec})
       ORDER BY ts DESC LIMIT 1`;

    await pg!`DELETE FROM host_events WHERE host_id = ${FULL} AND kind = 'rebalance_migrate'`;
    expect((await episodeSql(pg!, 1800)).length).toBe(0);          // quiet fleet: no episode

    // A move 5 minutes ago: past the cooldown, still inside the episode window.
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
              VALUES (${'he_ep_' + Date.now()}, ${FULL}, 'rebalance_migrate', 'info', 'ep',
                      now() - interval '5 minutes')`;
    const [mid] = await episodeSql(pg!, 1800);
    const age = Number(mid.age_sec);
    expect(Number.isFinite(age)).toBe(true);
    expect(age).toBeGreaterThan(REBALANCE_COOLDOWN_SEC);   // → not cooling down
    expect(age).toBeLessThan(REBALANCE_EPISODE_SEC);       // → but still mid-episode

    // An hour ago: the episode has expired, the fleet counts as settled again.
    await pg!`UPDATE host_events SET ts = now() - interval '1 hour'
               WHERE host_id = ${FULL} AND kind = 'rebalance_migrate'`;
    expect((await episodeSql(pg!, REBALANCE_EPISODE_SEC)).length).toBe(0);
  });

  dbTest("'rebalance_migrate' is accepted by the host_events kind constraint", async () => {
    // host_events.kind is constrained in some deployments; a kind the database
    // rejects would make the pass throw AFTER having already migrated sandboxes.
    const id = 'he_rebal_kind_' + Date.now();
    await pg!`INSERT INTO host_events (id, host_id, kind, severity, message, ts)
             VALUES (${id}, ${FULL}, 'rebalance_migrate', 'info', 'kind check', now())`;
    const [row] = await pg!`SELECT kind, severity FROM host_events WHERE id = ${id}`;
    expect(row.kind).toBe('rebalance_migrate');
    expect(row.severity).toBe('info');   // info: routine optimisation, never pages
  });
});
