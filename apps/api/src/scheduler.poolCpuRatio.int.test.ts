// overcommit.cpu_alloc_ratio_by_pool against real Postgres and the real exported
// functions: a host in a dedicated pool with an entry BELOW 1 is admitted only up
// to cpu_total × ITS ratio, a general host stays at the global ratio, and every
// path that computes the CPU ceiling agrees — schedule() (new placement + its
// atomic re-check), placementExclusions(), scheduleOnHost() (named host),
// reserveCapacity() (resident start) and residentStartFits().
//
// The shape is the fast pool's real host: 16 online cores advertised by the host
// agent as cpu_total = 16 × PT_CPU_OVERCOMMIT (5) = 80. A pool ratio of 0.4 is
// 32 guest vCPUs, two per physical core.
//
// Fleet isolation as in scheduler.poolRamRatio.int.test.ts: a fresh
// secret_policy_v sentinel per case, pool names carrying the pid.
//
// Every vCPU a host has allocated here is BACKED by a live sandbox row. A
// refused placement runs reconcileHostCapacity(), which rewrites cpu_allocated
// from the sandboxes table and retries; a bare counter would read as 0 on the
// retry and the refusal would never be seen. That is also what production does,
// so the ceiling is proven against the real allocation, not a hand-set number.

import { expect, beforeAll, afterAll, afterEach, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { cleanupOrg, makeHost, makeOrg, makeSandbox, makeTemplate } from './test/factories';
import { cpuAllocRatioFor, placementExclusions, reserveCapacity, residentStartFits, schedule, scheduleOnHost } from './scheduler';
import { K, resetConfig, setConfig } from './config';
import { db } from './db/client';
import { hosts } from './db/schema';
import { eq } from 'drizzle-orm';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
let orgId = '';
let templateId = '';

const FAST = `fast-${process.pid}`;
const CORES = 16;
const CPU_TOTAL = CORES * 5;            // what the host agent advertises (PT_CPU_OVERCOMMIT=5)
const RATIO = 0.4;                      // 2 guest vCPUs per physical core
const LINE = CPU_TOTAL * RATIO;         // 32
const GLOBAL = 1;                       // overcommit.cpu_alloc_ratio default
let policyV = 4_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;

async function host(opts: { pool?: string; cpuAllocated?: number; cpuUsedPct?: number } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  const md: any = {
    cpu_used_pct: opts.cpuUsedPct ?? 5, load1: 1, mem_used_pct: 40,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
  };
  await pg!`UPDATE hosts
               SET state = 'ready', pool = ${opts.pool ?? 'general'},
                   cpu_total = ${CPU_TOTAL}, cpu_allocated = 0,
                   ram_total_mb = 190000, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  if (opts.cpuAllocated) await occupy(id, opts.cpuAllocated);
  return id;
}

/** A running sandbox of `cpu` vCPUs on the host, and the counter to match. */
async function occupy(hostId: string, cpu: number): Promise<void> {
  const sbx = await makeSandbox(pg!, { orgId, templateId, hostId });
  await pg!`UPDATE sandboxes SET cpu = ${cpu}, ram_mb = 0, disk_gb = 0 WHERE id = ${sbx}`;
  await pg!`UPDATE hosts SET cpu_allocated = (
              SELECT COALESCE(SUM(cpu), 0) FROM sandboxes
               WHERE host_id = ${hostId} AND deleted_at IS NULL AND state = 'running')
             WHERE id = ${hostId}`;
}

const cpuOf = async (id: string) => Number((await pg!`SELECT cpu_allocated FROM hosts WHERE id = ${id}`)[0].cpu_allocated);
const setPoolRatio = (r = RATIO) => setConfig(K.CPU_ALLOC_RATIO_BY_POOL, { [FAST]: r }, 'scheduler.poolCpuRatio.int');
const clearPoolRatio = () => resetConfig(K.CPU_ALLOC_RATIO_BY_POOL, 'scheduler.poolCpuRatio.int');

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
  orgId = await makeOrg(pg);
  templateId = await makeTemplate(pg);
  // Pin the global so the arithmetic below is exact whatever the DB carried.
  await setConfig(K.CPU_ALLOC_RATIO, GLOBAL, 'scheduler.poolCpuRatio.int');
});
afterEach(async () => { if (pg) await clearPoolRatio().catch(() => {}); });
afterAll(async () => {
  if (!pg) return;
  await clearPoolRatio().catch(() => {});
  await resetConfig(K.CPU_ALLOC_RATIO, 'scheduler.poolCpuRatio.int').catch(() => {});
  await pg`DELETE FROM sandbox_billing_watermark WHERE sandbox_id IN (SELECT id FROM sandboxes WHERE org_id = ${orgId})`.catch(() => {});
  await pg`DELETE FROM sandboxes WHERE org_id = ${orgId}`.catch(() => {});
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await pg`DELETE FROM templates WHERE id = ${templateId}`.catch(() => {});
  await cleanupOrg(pg, orgId).catch(() => {});
  await pg.end();
});

describe('new placement (schedule)', () => {
  dbTest('a fast-pool host at 0.4 stops at 32 of its 80 advertised vCPUs; a general host stays at 80', async () => {
    await setPoolRatio();
    const REQ = { ramMb: 1024, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    const general = await host();
    expect(cpuAllocRatioFor(FAST)).toBe(RATIO);
    expect(cpuAllocRatioFor('general')).toBe(GLOBAL);

    // Fast: eight 4-vCPU runners fill the 32-vCPU line exactly; the ninth is refused.
    for (let i = 0; i < LINE / 4; i++) {
      const p = await schedule({ ...REQ, cpu: 4, pool: FAST, poolFallback: 'none' });
      expect(p?.hostId, `runner ${i + 1}`).toBe(fast);
      // The runner boots: its sandbox row is what the allocation stands for.
      await pg!`UPDATE hosts SET cpu_allocated = cpu_allocated - 4 WHERE id = ${fast}`;
      await occupy(fast, 4);
    }
    expect(await cpuOf(fast)).toBe(LINE);
    expect(await schedule({ ...REQ, cpu: 4, pool: FAST, poolFallback: 'none' })).toBeNull();
    expect(await schedule({ ...REQ, cpu: 1, pool: FAST, poolFallback: 'none' })).toBeNull();
    expect(await cpuOf(fast)).toBe(LINE);

    // General, with the same 32 vCPUs running: unchanged, 1.0 × 80 — 48 more fit, 49 do not.
    await occupy(general, LINE);
    expect(await schedule({ ...REQ, cpu: CPU_TOTAL - LINE + 1 })).toBeNull();
    expect((await schedule({ ...REQ, cpu: CPU_TOTAL - LINE }))?.hostId).toBe(general);
    expect(await cpuOf(general)).toBe(CPU_TOTAL);
  });

  dbTest('empty map = today: the fast host is back at cpu_total × the global ratio', async () => {
    await clearPoolRatio();
    const REQ = { ramMb: 1024, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST, cpuAllocated: LINE });
    expect(cpuAllocRatioFor(FAST)).toBe(GLOBAL);
    expect((await schedule({ ...REQ, cpu: 4, pool: FAST, poolFallback: 'none' }))?.hostId).toBe(fast);
  });

  dbTest('placementExclusions reports cpu_allocation_limit on the fast host only', async () => {
    await setPoolRatio();
    const REQ = { cpu: LINE + 1, ramMb: 1024, diskGb: 10, minSecretPolicyV: freshFleet() };
    const fast = await host({ pool: FAST });
    const general = await host();
    const excl = await placementExclusions(null, db, { ...REQ, pool: FAST, poolFallback: 'any' });
    const byId = new Map(excl.map((e) => [e.host_id, e]));
    expect(byId.get(fast)?.reason).toBe('cpu_allocation_limit');
    expect(byId.get(general)?.reason).toBeUndefined();   // 33 ≤ 80: not excluded
  });

  dbTest('the measured guard still refuses, whatever the pool ratio', async () => {
    await setPoolRatio(16);
    const REQ = { cpu: 1, ramMb: 1024, diskGb: 10, minSecretPolicyV: freshFleet() };
    await host({ pool: FAST, cpuUsedPct: 99 });
    expect(await schedule({ ...REQ, pool: FAST, poolFallback: 'none' })).toBeNull();
  });
});

describe('named-host and resident paths agree with placement', () => {
  const box = { cpu: 4, ramMb: 1024, diskGb: 10 };

  dbTest('scheduleOnHost refuses a fast host past its line, takes one under it', async () => {
    await setPoolRatio();
    freshFleet();
    const full = await host({ pool: FAST, cpuAllocated: LINE - 2 });   // 30 + 4 > 32
    expect(await scheduleOnHost(full, box)).toBeNull();
    const room = await host({ pool: FAST, cpuAllocated: LINE - 4 });   // 28 + 4 = 32
    expect((await scheduleOnHost(room, box))?.hostId).toBe(room);
    expect(await cpuOf(room)).toBe(LINE);
  });

  dbTest('reserveCapacity / residentStartFits use the same per-pool line', async () => {
    await setPoolRatio();
    freshFleet();
    const fast = await host({ pool: FAST, cpuAllocated: LINE - 2 });
    const [frow] = await db.select().from(hosts).where(eq(hosts.id, fast));
    expect(residentStartFits(frow as any, box)).toBe(false);
    expect(await reserveCapacity(fast, box)).toBe(false);
    expect(await cpuOf(fast)).toBe(LINE - 2);

    // The same allocation on a general host is far under 80.
    const general = await host({ cpuAllocated: LINE - 2 });
    const [grow] = await db.select().from(hosts).where(eq(hosts.id, general));
    expect(residentStartFits(grow as any, box)).toBe(true);
    expect(await reserveCapacity(general, box)).toBe(true);
  });

  dbTest('...and the fast host takes the box once the map is empty', async () => {
    await clearPoolRatio();
    freshFleet();
    const fast = await host({ pool: FAST, cpuAllocated: LINE - 2 });
    const [row] = await db.select().from(hosts).where(eq(hosts.id, fast));
    expect(residentStartFits(row as any, box)).toBe(true);
    expect(await reserveCapacity(fast, box)).toBe(true);
  });
});
