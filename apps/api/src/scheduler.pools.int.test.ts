// HOST POOLS — the scheduler's fence around dedicated hosts (src/hostPools.ts).
//
// What is claimed, against real Postgres and the real exported functions (no
// SQL replicas):
//   1. a pooled request lands in its pool, every draw, even when a general host
//      is the fatter target the lottery would otherwise prefer;
//   2. pool full + fallback 'any' → it spills to the general fleet, and says so
//      (Placement.pool = 'general');
//   3. pool full + fallback 'none' → null (the caller's no-capacity 503), and
//      placementExclusions names the fence rather than a resource;
//   4. a request with NO pool never lands on a dedicated host — not when the
//      dedicated host is emptier, and not when it is the only host with room;
//   5. region still applies inside the pool, and the spill stays in-region;
//   6. a pooled sandbox re-placed later (resume relocation, failover) keeps its
//      pool request; a strict one never spills; a resident box still starts on
//      its own host whatever the host's pool (reserveCapacity has no pool gate);
//   7. sandboxes.placed_pool is stamped by the trigger from the host it lands on.
//
// Fleet isolation: every schedule() case uses a fresh secret_policy_v sentinel
// no real host carries (same device as scheduler.cordon.int.test.ts), so the
// dev DB's other hosts are invisible. Pool names carry the pid for the same
// reason.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost, makeOrg, makeTemplate, cleanupOrg } from './test/factories';
import { placementExclusions, reserveCapacity, schedule } from './scheduler';
import { scheduleAvoidingGuestIp } from './guestIpPlacement';
import { poolPlacementForSandbox } from './hostPools';
import { db } from './db/client';
import { K, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
let ORG = '', TPL = '';

const FAST = `fast-${process.pid}`;
let policyV = 2_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;

const BOX = { cpu: 2, ramMb: 4096, diskGb: 10 };

/** A ready, healthy host in `pool` with room for several BOXes (or none: full). */
async function host(opts: { pool?: string; region?: string; full?: boolean; ramMb?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: opts.region ?? 'fr-par' });
  hostIds.push(id);
  const md: any = {
    cpu_used_pct: 5, load1: 1,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  };
  // "Full" is expressed as a host too small for the box, not as allocated
  // counters: schedule()'s inline recompute rebuilds the counters from live
  // sandbox rows before it gives up, and would quietly empty a fake-full host.
  const ram = opts.full ? 1024 : (opts.ramMb ?? 65536);
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${opts.pool ?? 'general'},
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${ram}, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

const resetAlloc = (id: string) =>
  pg!`UPDATE hosts SET cpu_allocated = 0, ram_allocated_mb = 0, disk_allocated_gb = 0 WHERE id = ${id}`;

// These cases are about tier order: many draws in a row, none of them a real
// boot. With the burst spill on, the fifth draw within 1.5 s would leave the
// pool for general by design (scheduler.burstSpill.int.test.ts covers that),
// so it is off here and restored after.
let spillBefore: unknown = undefined;
beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(6);
  ORG = await makeOrg(pg);
  TPL = await makeTemplate(pg, { state: 'ready' });
  spillBefore = (await pg`SELECT value FROM app_config WHERE key = ${K.POOL_BURST_SPILL_BOOTS}`)[0]?.value;
  await setConfig(K.POOL_BURST_SPILL_BOOTS, 0, 'scheduler.pools.int');
});
afterAll(async () => {
  if (!pg) return;
  if (spillBefore === undefined) await pg`DELETE FROM app_config WHERE key = ${K.POOL_BURST_SPILL_BOOTS}`.catch(() => {});
  else await pg`UPDATE app_config SET value = ${pg.json(spillBefore as any)} WHERE key = ${K.POOL_BURST_SPILL_BOOTS}`.catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${ORG})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${ORG}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${TPL}`.catch(() => {});
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch(() => {});
  await pg.end();
});

describe('schedule() and host pools', () => {
  dbTest('a pooled request lands in its pool on every draw, even against a fatter general host', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    // The general host is the bigger box: the free-RAM lottery would pick it
    // most of the time if the pool were only a preference.
    const general = await host({ ramMb: 262144 });
    const fast = await host({ pool: FAST, ramMb: 16384 });
    for (let i = 0; i < 10; i++) {
      const p = await schedule({ ...REQ, pool: FAST });
      expect(p?.hostId).toBe(fast);
      expect(p?.pool).toBe(FAST);
      await resetAlloc(fast);
    }
    const [g] = await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${general}`;
    expect(Number(g.ram_allocated_mb)).toBe(0);
  });

  dbTest("pool full + fallback 'any' (the default) spills to the general fleet, and reports it", async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const general = await host();
    await host({ pool: FAST, full: true });
    const implicit = await schedule({ ...REQ, pool: FAST });
    expect(implicit?.hostId).toBe(general);
    expect(implicit?.pool).toBe('general');
    await resetAlloc(general);
    const explicit = await schedule({ ...REQ, pool: FAST, poolFallback: 'any' });
    expect(explicit?.hostId).toBe(general);
    expect(explicit?.pool).toBe('general');
  });

  dbTest("pool full + fallback 'none' refuses, and the diagnosis names the fence", async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const general = await host();
    const fullFast = await host({ pool: FAST, full: true });
    expect(await schedule({ ...REQ, pool: FAST, poolFallback: 'none' })).toBeNull();
    const [g] = await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${general}`;
    expect(Number(g.ram_allocated_mb), 'a strict refusal must not book the general host').toBe(0);

    const excl = await placementExclusions(null, db, { ...REQ, pool: FAST, poolFallback: 'none' });
    const byId = new Map(excl.map((e) => [e.host_id, e]));
    expect(byId.get(general)?.reason).toBe('pool_not_requested:general');
    expect(byId.get(fullFast)?.reason).toBe('ram_allocation_limit');
    expect(byId.get(fullFast)?.pool).toBe(FAST);
  });

  dbTest('an unpooled request never lands on a dedicated host — not even the emptiest', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST, ramMb: 262144 });
    const general = await host({ ramMb: 16384 });
    for (let i = 0; i < 10; i++) {
      const p = await schedule(REQ);
      expect(p?.hostId).toBe(general);
      expect(p?.pool).toBe('general');
      await resetAlloc(general);
    }
    // 'general' named explicitly is the same request as no pool.
    expect((await schedule({ ...REQ, pool: 'general' }))?.hostId).toBe(general);
    const [f] = await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${fast}`;
    expect(Number(f.ram_allocated_mb)).toBe(0);
  });

  dbTest('an unpooled request refuses rather than take the ONLY host with room when it is dedicated', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    await host({ full: true });
    expect(await schedule(REQ)).toBeNull();
    const excl = await placementExclusions(null, db, REQ);
    const mine = excl.find((e) => e.host_id === fast);
    expect(mine?.reason).toBe(`pool_dedicated:${FAST}`);
    expect(mine?.pool).toBe(FAST);
  });

  dbTest('region applies inside the pool, and the spill stays in-region', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    // eu-west = {eu-west, fr-par, nl-ams} (regionsDefault.ts); us-east is elsewhere.
    const fastEu = await host({ pool: FAST, region: 'fr-par' });
    const fastUs = await host({ pool: FAST, region: 'us-east', ramMb: 262144 });
    const generalEu = await host({ region: 'nl-ams' });
    for (let i = 0; i < 5; i++) {
      const p = await schedule({ ...REQ, pool: FAST, region: 'eu-west' });
      expect(p?.hostId).toBe(fastEu);
      await resetAlloc(fastEu);
    }
    // Fill the in-region fast host: the spill must go to the in-region general
    // host, never to the out-of-region fast one.
    await pg!`UPDATE hosts SET ram_total_mb = 1024 WHERE id = ${fastEu}`;
    const spill = await schedule({ ...REQ, pool: FAST, region: 'eu-west' });
    expect(spill?.hostId).toBe(generalEu);
    expect(spill?.pool).toBe('general');
    // And the out-of-region fast host does serve its own region.
    expect((await schedule({ ...REQ, pool: FAST, region: 'us-east' }))?.hostId).toBe(fastUs);
  });

  dbTest('a pool name with different case or the general alias is normalized, an unknown pool simply spills', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const general = await host();
    const fast = await host({ pool: FAST });
    expect((await schedule({ ...REQ, pool: FAST.toUpperCase() }))?.hostId).toBe(fast);
    expect((await schedule({ ...REQ, pool: 'no-such-pool' }))?.hostId).toBe(general);
    expect(await schedule({ ...REQ, pool: 'no-such-pool', poolFallback: 'none' })).toBeNull();
  });
});

describe('re-placing an existing pooled sandbox (resume relocation, failover)', () => {
  const sandboxOn = async (hostId: string, pool: string | null, fallback: string | null) => {
    const id = `sbx_pooltest_${process.pid}_${Math.random().toString(36).slice(2, 10)}`;
    await pg!`INSERT INTO sandboxes (id, org_id, template_id, host_id, state, cpu, ram_mb, disk_gb, created_at, pool, pool_fallback)
              VALUES (${id}, ${ORG}, ${TPL}, ${hostId}, 'stopped', ${BOX.cpu}, ${BOX.ramMb}, ${BOX.diskGb}, now(), ${pool}, ${fallback})`;
    return id;
  };

  dbTest('placed_pool is stamped from the host on insert and on every host move', async () => {
    freshFleet();
    const fast = await host({ pool: FAST });
    const general = await host();
    const id = await sandboxOn(fast, FAST, 'any');
    const [a] = await pg!`SELECT placed_pool FROM sandboxes WHERE id = ${id}`;
    expect(a.placed_pool).toBe(FAST);
    await pg!`UPDATE sandboxes SET host_id = ${general} WHERE id = ${id}`;
    const [b] = await pg!`SELECT placed_pool FROM sandboxes WHERE id = ${id}`;
    expect(b.placed_pool).toBe('general');
    // A write that does not move the host leaves the stamp alone, even if the
    // host has since changed pool: placed_pool is where it LANDED.
    await pg!`UPDATE hosts SET pool = ${FAST} WHERE id = ${general}`;
    await pg!`UPDATE sandboxes SET state = 'running' WHERE id = ${id}`;
    const [c] = await pg!`SELECT placed_pool FROM sandboxes WHERE id = ${id}`;
    expect(c.placed_pool).toBe('general');
    // Clearing host_id keeps the last pool.
    await pg!`UPDATE sandboxes SET host_id = NULL WHERE id = ${id}`;
    const [d] = await pg!`SELECT placed_pool FROM sandboxes WHERE id = ${id}`;
    expect(d.placed_pool).toBe('general');
  });

  dbTest('a stopped pooled sandbox relocated on resume stays in its pool', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const src = await host({ pool: FAST });
    const target = await host({ pool: FAST });
    const general = await host({ ramMb: 262144 });
    const id = await sandboxOn(src, FAST, 'any');
    const [sbx] = await pg!`SELECT id, host_id AS "hostId", internal_ip AS "internalIp", pool, pool_fallback AS "poolFallback" FROM sandboxes WHERE id = ${id}`;
    // The /start relocation call shape: source excluded, pool taken from the row.
    const p = await scheduleAvoidingGuestIp({ ...REQ, excludeHostIds: [src] }, sbx as any, 'test');
    expect(p?.hostId).toBe(target);
    expect(p?.pool).toBe(FAST);
    const [g] = await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${general}`;
    expect(Number(g.ram_allocated_mb)).toBe(0);
  });

  dbTest('the raw-SQL relocation paths read the same request off the row', async () => {
    const REQ = { ...BOX, minSecretPolicyV: freshFleet() };
    const src = await host({ pool: FAST });
    const general = await host();
    await host({ pool: FAST, full: true });
    const strict = await sandboxOn(src, FAST, 'none');
    const loose = await sandboxOn(src, FAST, null);
    const unpooled = await sandboxOn(general, null, null);
    expect(await poolPlacementForSandbox(strict, db)).toEqual({ pool: FAST, poolFallback: 'none' });
    expect(await poolPlacementForSandbox(loose, db)).toEqual({ pool: FAST, poolFallback: 'any' });
    expect(await poolPlacementForSandbox(unpooled, db)).toEqual({ pool: null, poolFallback: 'any' });
    // Failover of a strict box when its pool has no other room: refuse (the
    // reconciler retries next cycle) rather than drop it into general.
    expect(await schedule({ ...REQ, excludeHostIds: [src], ...(await poolPlacementForSandbox(strict, db)) })).toBeNull();
    // The loose one spills.
    const spill = await schedule({ ...REQ, excludeHostIds: [src], ...(await poolPlacementForSandbox(loose, db)) });
    expect(spill?.hostId).toBe(general);
    // The unpooled one never takes the fast source host even when it is the
    // only one with room.
    await pg!`UPDATE hosts SET ram_total_mb = 1024 WHERE id = ${general}`;
    expect(await schedule({ ...REQ, ...(await poolPlacementForSandbox(unpooled, db)) })).toBeNull();
  });

  dbTest('a resident box starts on its own host whatever that host\'s pool (pinned paths ignore pools)', async () => {
    freshFleet();
    const h = await host();
    await sandboxOn(h, null, null);
    // An operator moves the host into the dedicated pool while a general box
    // is stopped on it. /start re-takes capacity through reserveCapacity; a
    // pool must never make a stopped sandbox unstartable.
    await pg!`UPDATE hosts SET pool = ${FAST} WHERE id = ${h}`;
    expect(await reserveCapacity(h, BOX)).toBe(true);
  });
});
