// overcommit.ram_alloc_ratio_by_pool against real Postgres and the real exported
// functions: a host in a dedicated pool with an entry is admitted up to
// ram_total_mb × ITS ratio, a general host stays at the global ratio, and every
// path that computes the ceiling agrees — schedule() (new placement + its atomic
// re-check), placementExclusions(), reserveCapacity() (resident start),
// residentStartFits(), publicCapacity-style views and alert-cron's fleetSlots.
//
// Fleet isolation as in scheduler.pools.int.test.ts: a fresh secret_policy_v
// sentinel per case, pool names carrying the pid.

import { expect, beforeAll, afterAll, afterEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { placementExclusions, ramAllocRatioFor, reserveCapacity, residentStartFits, schedule } from './scheduler';
import { K, resetConfig, setConfig } from './config';
import { db } from './db/client';
import { hosts } from './db/schema';
import { eq } from 'drizzle-orm';
import { gather, readConfig } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

const FAST = `fast-${process.pid}`;
const RATIO = 2.5;
const GLOBAL = 0.8;
const RAM = 8192;                      // every host here: 8 GiB raw
let policyV = 3_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;

async function host(opts: { pool?: string; allocatedMb?: number; memUsedPct?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  const md: any = {
    cpu_used_pct: 5, load1: 1, mem_used_pct: opts.memUsedPct ?? 40,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  };
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${opts.pool ?? 'general'},
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${RAM}, ram_allocated_mb = ${opts.allocatedMb ?? 0},
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

const ramOf = async (id: string) => Number((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${id}`)[0].ram_allocated_mb);
const setPoolRatio = () => setConfig(K.RAM_ALLOC_RATIO_BY_POOL, { [FAST]: RATIO }, 'scheduler.poolRamRatio.int');
const clearPoolRatio = () => resetConfig(K.RAM_ALLOC_RATIO_BY_POOL, 'scheduler.poolRamRatio.int');

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  // Pin the global so the arithmetic below is exact whatever the DB carried.
  await setConfig(K.RAM_ALLOC_RATIO, GLOBAL, 'scheduler.poolRamRatio.int');
});
afterEach(async () => { if (pg) await clearPoolRatio().catch(() => {}); });
afterAll(async () => {
  if (!pg) return;
  await clearPoolRatio().catch(() => {});
  await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.poolRamRatio.int').catch(() => {});
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await pg.end();
});

describe('new placement (schedule)', () => {
  dbTest('a fast-pool host admits up to 2.5x its RAM, a general host stays at the global ratio', async () => {
    await setPoolRatio();
    const REQ = { cpu: 1, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    const general = await host();
    expect(ramAllocRatioFor(FAST)).toBe(RATIO);
    expect(ramAllocRatioFor('general')).toBe(GLOBAL);

    // Fast: exactly 2.5 × 8192 = 20480 fits; one MiB more does not.
    const p = await schedule({ ...REQ, ramMb: RAM * RATIO, pool: FAST, poolFallback: 'none' });
    expect(p?.hostId).toBe(fast);
    expect(await ramOf(fast)).toBe(RAM * RATIO);
    await pg!`UPDATE hosts SET ram_allocated_mb = 0 WHERE id = ${fast}`;
    expect(await schedule({ ...REQ, ramMb: RAM * RATIO + 1, pool: FAST, poolFallback: 'none' })).toBeNull();

    // General: 0.8 × 8192 = 6553.6 — 6553 fits, 6554 does not, map or no map.
    expect((await schedule({ ...REQ, ramMb: 6553 }))?.hostId).toBe(general);
    await pg!`UPDATE hosts SET ram_allocated_mb = 0 WHERE id = ${general}`;
    expect(await schedule({ ...REQ, ramMb: 6554 })).toBeNull();
  });

  dbTest('empty map = today: the fast host is back at the global ratio', async () => {
    await clearPoolRatio();
    const REQ = { cpu: 1, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    expect(ramAllocRatioFor(FAST)).toBe(GLOBAL);
    expect(await schedule({ ...REQ, ramMb: RAM * RATIO, pool: FAST, poolFallback: 'none' })).toBeNull();
    expect((await schedule({ ...REQ, ramMb: 6553, pool: FAST, poolFallback: 'none' }))?.hostId).toBe(fast);
  });

  dbTest('placementExclusions reports the per-pool ceiling', async () => {
    await setPoolRatio();
    const REQ = { cpu: 1, ramMb: RAM * RATIO + 1, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    const general = await host();
    const excl = await placementExclusions(null, db, { ...REQ, pool: FAST, poolFallback: 'any' });
    const byId = new Map(excl.map((e) => [e.host_id, e]));
    expect(byId.get(fast)?.reason).toBe('ram_allocation_limit');
    expect(byId.get(fast)?.ram_limit_mb).toBeCloseTo(RAM * RATIO, 6);
    expect(byId.get(general)?.ram_limit_mb).toBeCloseTo(RAM * GLOBAL, 6);
  });
});

describe('resident start (reserveCapacity / residentStartFits) agrees with placement', () => {
  const box = { cpu: 1, ramMb: 4096, diskGb: 10 };

  dbTest('a fast host packed past its raw RAM still takes its own box back under 2.5x', async () => {
    await setPoolRatio();
    freshFleet();
    const fast = await host({ pool: FAST, allocatedMb: 16_000 });      // 16000 + 4096 ≤ 20480
    const [row] = await db.select().from(hosts).where(eq(hosts.id, fast));
    expect(residentStartFits(row as any, box)).toBe(true);
    expect(await reserveCapacity(fast, box)).toBe(true);
    expect(await ramOf(fast)).toBe(16_000 + 4096);
  });

  dbTest('the same packing on a general host is refused (global ratio)', async () => {
    await setPoolRatio();
    freshFleet();
    const general = await host({ allocatedMb: 16_000 });
    const [row] = await db.select().from(hosts).where(eq(hosts.id, general));
    expect(residentStartFits(row as any, box)).toBe(false);
    expect(await reserveCapacity(general, box)).toBe(false);
  });

  dbTest('...and on the fast host too once the map is empty', async () => {
    await clearPoolRatio();
    freshFleet();
    const fast = await host({ pool: FAST, allocatedMb: 16_000 });
    const [row] = await db.select().from(hosts).where(eq(hosts.id, fast));
    expect(residentStartFits(row as any, box)).toBe(false);
    expect(await reserveCapacity(fast, box)).toBe(false);
  });

  dbTest('the measured backstop still refuses a fast host whose real memory is high', async () => {
    await setPoolRatio();
    freshFleet();
    const fast = await host({ pool: FAST, allocatedMb: 16_000, memUsedPct: 95 });
    expect(await reserveCapacity(fast, box)).toBe(false);
    const REQ = { cpu: 1, ramMb: 1024, diskGb: 10, minSecretPolicyV: policyV };
    expect(await schedule({ ...REQ, pool: FAST, poolFallback: 'none' })).toBeNull();
  });
});

describe('alert-cron fleetSlots counts only the general pool', () => {
  dbTest('a dedicated host adds no slots, with or without its per-pool ratio', async () => {
    // Earlier cases' fast hosts would count too: take them out of the fleet.
    if (hostIds.length) await pg!`UPDATE hosts SET state = 'draining' WHERE id = ANY(${hostIds})`;
    freshFleet();
    const cfg = { ...readConfig({}), boxRamMb: 1024, boxCpu: 1, boxDiskGb: 1 };
    const before = (await gather(pg!, cfg)).metrics.fleetSlots as number;
    await host({ pool: FAST });
    expect((await gather(pg!, cfg)).metrics.fleetSlots).toBe(before);
    await setPoolRatio();
    const g = await gather(pg!, cfg);
    expect(g.failed).not.toContain('fleetSlots');
    // A packed general fleet must still page, however much room the fast host has.
    expect(g.metrics.fleetSlots).toBe(before);
    await clearPoolRatio();
  });

  dbTest('a general host counts at the global ratio, whatever the per-pool map says', async () => {
    if (hostIds.length) await pg!`UPDATE hosts SET state = 'draining' WHERE id = ANY(${hostIds})`;
    freshFleet();
    const cfg = { ...readConfig({}), boxRamMb: 1024, boxCpu: 1, boxDiskGb: 1 };
    const before = (await gather(pg!, cfg)).metrics.fleetSlots as number;
    await host({});
    await setPoolRatio();
    // 8192 × 0.8 → 6 slots of 1 GiB, map or no map.
    expect((await gather(pg!, cfg)).metrics.fleetSlots as number).toBe(before + 6);
    await clearPoolRatio();
  });
});
