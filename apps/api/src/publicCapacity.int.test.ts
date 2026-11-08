// GET /v1/capacity must promise only what the scheduler will place — against a
// REAL Postgres, because the predicates are SQL (scheduler.ts) and only running
// them proves the two agree.
//
// giga account.capacity_predicts_placement (dev, 2026-10-16): /v1/capacity said
// ramMb.maxOneHost 6967 while POST /v1/sandboxes 1c/1024MB was refused on both
// hosts for ram_allocation_limit — raw ram_total - ram_allocated, where the
// scheduler admits against ram_total × ram_alloc_ratio, on healthy hosts only.
//
// The fixture hosts are sized far past anything else a test database holds, so
// the assertions read the fixtures' contribution as a delta and as the max.
//
// Run: `bun test src/publicCapacity.int.test.ts`
import { expect, afterAll } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { makeHost } from './test/factories';
import { publicCapacity } from './publicCapacity';
import { cpuAllocRatio, ramAllocRatio } from './scheduler';

const pg = intPg(2);
const made: string[] = [];

const T = 10_000_000; // MB of RAM on a fixture host — ~10 TB, bigger than any real row
async function host(opts: {
  state?: string; ramAlloc?: number; cpuAlloc?: number; pool?: string; metadata?: Record<string, unknown>; staleS?: number;
}): Promise<string> {
  const id = await makeHost(pg, {
    state: opts.state ?? 'ready',
    lastHeartbeat: new Date(Date.now() - (opts.staleS ?? 0) * 1000),
  });
  made.push(id);
  await pg`UPDATE hosts SET cpu_total = 1000, cpu_allocated = ${opts.cpuAlloc ?? 0},
                            ram_total_mb = ${T}, ram_allocated_mb = ${opts.ramAlloc ?? 0},
                            disk_total_gb = 100000, disk_allocated_gb = 0,
                            pool = ${opts.pool ?? 'general'},
                            metadata = ${pg.json({ volChunkV: 3, cpu_used_pct: 5, mem_used_pct: 5, ...(opts.metadata ?? {}) })}
           WHERE id = ${id}`;
  return id;
}

afterAll(async () => {
  if (DB_READY) for (const id of made) await pg`DELETE FROM hosts WHERE id = ${id}`;
  await pg.end();
});

dbTest('free and maxOneHost count only headroom the scheduler would hand out', async () => {
  const before = await publicCapacity();

  // Over-committed by the ratio: raw headroom 1 TB, allocatable headroom none.
  // The old endpoint reported this host's 1,000,000 MB as maxOneHost.
  await host({ ramAlloc: T - 1_000_000 });
  // Healthy, empty, general: the only fixture that may place anything.
  await host({ ramAlloc: T / 2 });
  // Each of these is ready but takes no new work.
  await host({ staleS: 120 });                                   // heartbeat stale
  await host({ metadata: { cordoned: 'true' } });                // cordoned
  await host({ metadata: { cpu_used_pct: 99 } });                // cpu saturated
  await host({ pool: 'giga-dedicated' });                        // dedicated pool
  await host({ state: 'draining' });                             // not ready at all

  const after = await publicCapacity();
  const room = Math.floor(T * ramAllocRatio() - T / 2);
  expect(after.ramMb.maxOneHost).toBe(room);
  expect(after.ramMb.free - before.ramMb.free).toBe(room);
  // CPU uses its ratio too: 1000 vCPU × cpu_alloc_ratio on the one host that takes work.
  expect(after.cpu.maxOneHost).toBe(Math.floor(1000 * cpuAllocRatio()));
  // total is the allocatable size of the ready general fleet, healthy or not:
  // five fixtures (not the dedicated pool, not the draining host).
  expect(after.ramMb.total - before.ramMb.total).toBe(Math.floor(5 * T * ramAllocRatio()));
});

dbTest('a host with headroom by the old arithmetic but none by the ratio offers nothing', async () => {
  const before = await publicCapacity();
  await host({ ramAlloc: Math.ceil(T * ramAllocRatio()) + 1 });
  const after = await publicCapacity();
  expect(after.ramMb.free).toBe(before.ramMb.free);
});
