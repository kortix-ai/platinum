// GPU hosts (hosts.gpu_total > 0) against real Postgres and the real schedule():
// a create without a GPU goes to a host without one whenever one has room, even
// past a GPU host holding its warm snapshot; a fleet of GPU hosts only still
// places it; a GPU host is never filled past its raw RAM, whatever the ratio or
// the org's RAM overcommit factor (a fractional one too: 1.37 runs through every
// placement statement, so a factor bound as an integer fails here, not in prod).
//
// Fleet isolation as in scheduler.poolRamRatio.int.test.ts: a fresh
// secret_policy_v sentinel per case.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { newBurstSpread, newCapacityReconcileDeferral, placementExclusions, reserveHost, schedule, settleBurstSpread } from './scheduler';
import { K, resetConfig, setConfig } from './config';
import { db } from './db/client';
import { regionRoom } from './browsers/poolCapacity';
import { gather, readConfig } from '../scripts/alert-cron';

let pg: ReturnType<typeof postgres> | null = null;
const hostIds: string[] = [];
const RAM = 8192;
let policyV = 5_000_000 + (process.pid % 100_000) * 10;
const freshFleet = () => ++policyV;

async function host(opts: { gpus?: number; snapshot?: string } = {}): Promise<string> {
  const id = await makeHost(pg!, { state: 'ready', region: 'fr-par' });
  hostIds.push(id);
  const md: any = {
    cpu_used_pct: 5, load1: 1, mem_used_pct: 40,
    diskUsage: { fsTotalBytes: 6_000_000_000_000, fsAvailBytes: 5_000_000_000_000 },
    ...(opts.snapshot ? { snapshotTemplates: [{ name: opts.snapshot }] } : {}),
  };
  await pg!`UPDATE hosts
               SET state = 'ready', pool = 'general',
                   cpu_total = 64, cpu_allocated = 0,
                   ram_total_mb = ${RAM}, ram_allocated_mb = 0,
                   disk_total_gb = 2000, disk_allocated_gb = 0,
                   gpu_total = ${opts.gpus ?? 0}, gpu_allocated = 0,
                   proxy_reachable = true, secret_policy_v = ${policyV},
                   family = '', last_heartbeat = now(),
                   metadata = ${pg!.json({ ...md, ...(opts.gpus ? { gpus: [{ bdf: '0000:01:00.0', model: '10de:2330', state: 'free' }] } : {}) } as any)}::jsonb
             WHERE id = ${id}`;
  return id;
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg(4);
});
afterAll(async () => {
  if (!pg) return;
  await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.gpuProtect.int').catch(() => {});
  for (const id of hostIds) await pg`DELETE FROM hosts WHERE id = ${id}`.catch(() => {});
  await pg.end();
});

describe('a create without a GPU', () => {
  dbTest('lands on the host without one, even past a GPU host with its warm snapshot', async () => {
    const REQ = { cpu: 1, ramMb: 512, diskGb: 10, minSecretPolicyV: freshFleet(), preferSnapshotName: 'snap-gpu-int' };
    await host({ gpus: 1, snapshot: 'snap-gpu-int' });
    const cpu = await host();
    for (let i = 0; i < 5; i++) expect((await schedule(REQ))?.hostId).toBe(cpu);
  });

  dbTest('still places on a fleet of GPU hosts only', async () => {
    const REQ = { cpu: 1, ramMb: 512, diskGb: 10, minSecretPolicyV: freshFleet() };
    const gpu = await host({ gpus: 1 });
    expect((await schedule(REQ))?.hostId).toBe(gpu);
  });

  dbTest('a GPU create still takes the GPU host', async () => {
    const REQ = { cpu: 1, ramMb: 512, diskGb: 10, minSecretPolicyV: freshFleet() };
    await host();
    const gpu = await host({ gpus: 1 });
    expect((await schedule({ ...REQ, gpus: 1, gpuType: null }))?.hostId).toBe(gpu);
  });
});

describe('a GPU host never overcommits RAM', () => {
  dbTest('with ram_alloc_ratio 1.3 a CPU host takes 1.3x its RAM, a GPU host its raw RAM only', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.gpuProtect.int');
    try {
      const REQ = { cpu: 1, diskGb: 10, minSecretPolicyV: freshFleet() };
      const gpu = await host({ gpus: 1 });
      expect(await schedule({ ...REQ, ramMb: RAM + 1, gpus: 1, gpuType: null })).toBeNull();
      expect((await schedule({ ...REQ, ramMb: RAM, gpus: 1, gpuType: null }))?.hostId).toBe(gpu);
      freshFleet();
      const cpu = await host();
      expect((await schedule({ ...REQ, minSecretPolicyV: policyV, ramMb: Math.floor(RAM * 1.3) }))?.hostId).toBe(cpu);
    } finally {
      await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.gpuProtect.int');
    }
  });
});

describe('a fractional per-org RAM overcommit (1.37)', () => {
  // Global ratio pinned at 1: a CPU host's line is 8,192 x 1.37 = 11,223 MB with
  // the factor, a GPU host's stays 8,192 (the factor is 1 there). Each placement
  // in its own transaction, as the create runs (scheduler.orgRamOvercommit.int).
  const F = 1.37;
  const BIG = 10_000;   // over the raw RAM, under the scaled line
  const place = (r: any) => db.transaction(async (tx: any) => (await schedule(r, tx))?.hostId ?? null);
  const reserve = (r: any) => db.transaction(async (tx: any) => (await reserveHost(r, tx))?.id ?? null);
  const req = (ramMb: number) => ({
    cpu: 1, ramMb, diskGb: 10, minSecretPolicyV: policyV, ramOvercommit: F,
    deferCapacityReconcile: newCapacityReconcileDeferral(),
  });

  dbTest('a CPU host takes a box past its raw RAM; a GPU host only its raw RAM, in every statement', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1, 'scheduler.gpuProtect.int');
    try {
      // GPU host only: the factor is 1 there, so 10,000 MB is refused by
      // schedule(), reserveHost() and the burst-spread pick alike, and 8,192 fits.
      freshFleet();
      const gpu = await host({ gpus: 1 });
      expect(await place(req(BIG))).toBeNull();
      expect(await reserve(req(BIG))).toBeNull();
      const s0 = newBurstSpread();
      expect(await reserve({ ...req(BIG), burstSpread: s0 })).toBeNull();
      settleBurstSpread(s0, null);
      const gpuWhy = (await placementExclusions(null, db, { cpu: 1, ramMb: BIG, diskGb: 10, ramOvercommit: F }))
        .find((e) => e.host_id === gpu);
      expect(gpuWhy?.reason).toBe('ram_allocation_limit');
      expect(gpuWhy?.ram_limit_mb).toBeCloseTo(RAM, 6);
      expect(await place(req(RAM))).toBe(gpu);

      // CPU host: the same 10,000 MB box places through each statement.
      freshFleet();
      const cpu = await host();
      expect(await place(req(BIG))).toBe(cpu);
      freshFleet();
      const cpu2 = await host();
      expect(await reserve(req(BIG))).toBe(cpu2);
      freshFleet();
      const cpu3 = await host();
      const s1 = newBurstSpread();
      expect(await reserve({ ...req(BIG), burstSpread: s1 })).toBe(cpu3);
      settleBurstSpread(s1, null);
      await pg!`UPDATE hosts SET ram_allocated_mb = ${BIG} WHERE id = ${cpu3}`;
      const cpuWhy = (await placementExclusions(null, db, { cpu: 1, ramMb: BIG, diskGb: 10, ramOvercommit: F }))
        .find((e) => e.host_id === cpu3);
      expect(cpuWhy?.ram_limit_mb).toBeCloseTo(RAM * F, 6);
    } finally {
      await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.gpuProtect.int');
    }
  });
});

describe('a warm-pool fill (excludeGpuHosts) never takes a GPU host', () => {
  const place = (r: any) => db.transaction(async (tx: any) => (await schedule(r, tx))?.hostId ?? null);
  const reserve = (r: any) => db.transaction(async (tx: any) => (await reserveHost(r, tx))?.id ?? null);
  const req = () => ({ cpu: 1, ramMb: 512, diskGb: 10, minSecretPolicyV: policyV, deferCapacityReconcile: newCapacityReconcileDeferral() });

  dbTest('on a fleet of GPU hosts only a fill is refused, by every placement path; a real create still places', async () => {
    freshFleet();
    const gpu = await host({ gpus: 1 });
    expect(await place({ ...req(), excludeGpuHosts: true })).toBeNull();
    expect(await reserve({ ...req(), excludeGpuHosts: true })).toBeNull();
    const s = newBurstSpread();
    expect(await reserve({ ...req(), excludeGpuHosts: true, burstSpread: s })).toBeNull();
    settleBurstSpread(s, null);
    expect(await place(req())).toBe(gpu);
  });

  dbTest('with the host without a GPU full, a fill is refused rather than falling back to the GPU host', async () => {
    freshFleet();
    await host({ gpus: 1 });
    const cpu = await host();
    expect(await place({ ...req(), excludeGpuHosts: true })).toBe(cpu);
    await pg!`UPDATE hosts SET ram_allocated_mb = ram_total_mb * 2 WHERE id = ${cpu}`;
    expect(await place({ ...req(), excludeGpuHosts: true })).toBeNull();
  });

  dbTest('the warm pools\' region room counts no GPU host', async () => {
    const before = await regionRoom();
    freshFleet();
    await host({ gpus: 1 });
    const gpuRoom = await regionRoom();
    expect({ allocatable: gpuRoom.allocatable, free: gpuRoom.free }).toEqual({ allocatable: before.allocatable, free: before.free });
    await host();
    expect((await regionRoom()).allocatable).toBeGreaterThan(before.allocatable);
  });
});

describe('alert-cron fleetSlots holds a GPU host to its raw RAM', () => {
  dbTest('with ram_alloc_ratio 1.3, 8 GiB on a GPU host is 8 slots of 1 GiB; on a host without one, 10', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.gpuProtect.int');
    try {
      const cfg = { ...readConfig({}), boxRamMb: 1024, boxCpu: 1, boxDiskGb: 1 };
      const slots = async () => (await gather(pg!, cfg)).metrics.fleetSlots as number;
      const before = await slots();
      freshFleet();
      await host({ gpus: 1 });
      expect(await slots()).toBe(before + 8);
      await host();
      expect(await slots()).toBe(before + 8 + Math.floor(RAM * 1.3 / 1024));
    } finally {
      await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.gpuProtect.int');
    }
  });
});
