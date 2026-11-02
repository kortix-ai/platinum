// A /start of a box that already lives on a host must never be refused where a
// NEW sandbox would be admitted.
//
// PROD 2026-10-15: overcommit.ram_alloc_ratio is 1.3, so schedule() offers new
// sandboxes until ram_allocated_mb reaches 1.3 x ram_total_mb. reserveCapacity()
// (which backs /start of a stopped box on its own host) held resumes to the RAW
// total. Creates filled the hosts past it and every resume there answered 503
// "host saturated": 12,109 /start 503s in 30 h (28.6 %), sampled live with the
// host's raw free RAM under the box while MEASURED memory use sat near 45 %.
//
// The fix lets a resident start use the same overcommit headroom, gated by the
// same measured guard (host_ram_refuse_pct) that makes it safe for creates. Below
// the raw line nothing changes. Real Postgres, real exported function.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { reserveCapacity } from './scheduler';
import { K, resetConfig, setConfig } from './config';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];

/** A 64 GiB host with `allocatedMb` already taken and the given measured memory use. */
async function host(allocatedMb: number, memUsedPct: number | null): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready' });
  hostIds.push(id);
  const md: any = { cpu_used_pct: 5, load1: 1 };
  if (memUsedPct !== null) md.mem_used_pct = memUsedPct;
  await pg!`UPDATE hosts
               SET state = 'ready', cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = 65536, ram_allocated_mb = ${allocatedMb},
                   disk_total_gb = 2000, disk_allocated_gb = 0, gpu_total = 0, gpu_allocated = 0,
                   proxy_reachable = true, last_heartbeat = now(),
                   metadata = ${pg!.json(md)}::jsonb
             WHERE id = ${id}`;
  return id;
}

const box = { cpu: 2, ramMb: 8192, diskGb: 20 };
const ramOf = async (id: string) => Number((await pg!`SELECT ram_allocated_mb FROM hosts WHERE id = ${id}`)[0].ram_allocated_mb);

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(2);
});

afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.resumeOvercommit.int').catch(() => {});
  if (hostIds.length) await pg`DELETE FROM hosts WHERE id = ANY(${hostIds})`.catch(() => {});
  await pg.end();
});

describe('a resident /start may use the overcommit headroom new placement gets', () => {
  dbTest('ratio 1.3, past the raw line, memory healthy: the resume is admitted', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(62_000, 45);            // 3.5 GiB raw free, 79 GiB allocatable at 1.3
    expect(await reserveCapacity(id, box)).toBe(true);
    expect(await ramOf(id)).toBe(62_000 + 8192);
  });

  dbTest('…but not when the host is MEASURED near full', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(62_000, 95);
    expect(await reserveCapacity(id, box)).toBe(false);
    expect(await ramOf(id)).toBe(62_000);         // a refusal reserves nothing
  });

  dbTest('…and not when the host does not report measured memory (fails closed)', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(62_000, null);
    expect(await reserveCapacity(id, box)).toBe(false);
  });

  dbTest('…and not past the overcommit ceiling itself', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(80_000, 45);            // 85,197 allocatable: 8 GiB more does not fit
    expect(await reserveCapacity(id, box)).toBe(false);
  });

  dbTest('a ratio at or below 1 changes nothing: the raw line still rules', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 0.8, 'scheduler.resumeOvercommit.int');
    const id = await host(62_000, 45);
    expect(await reserveCapacity(id, box)).toBe(false);
  });

  dbTest('below the raw line a resume is admitted whatever memory reads (unchanged)', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(0, 99);
    expect(await reserveCapacity(id, box)).toBe(true);
  });

  // A fork can only land on its parent's host. Held to the raw line it was stricter
  // than a create of the same shape there: load lane 2026-10-17, 36 forks of a
  // 1c/2 GB parent, 6 shed 503 "host saturated" at the raw line on a host creates
  // could still fill to 1.3x.
  dbTest('new placement (clone/fork) gets the headroom a create gets', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    const id = await host(62_000, 45);
    expect(await reserveCapacity(id, { ...box, newPlacement: true })).toBe(true);
    expect(await ramOf(id)).toBe(62_000 + 8192);
  });

  dbTest('…under the same measured guard, failing closed, and never past the ceiling', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.resumeOvercommit.int');
    expect(await reserveCapacity(await host(62_000, 95), { ...box, newPlacement: true })).toBe(false);
    expect(await reserveCapacity(await host(62_000, null), { ...box, newPlacement: true })).toBe(false);
    expect(await reserveCapacity(await host(80_000, 45), { ...box, newPlacement: true })).toBe(false);
  });
});
