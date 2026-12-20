// GPU hosts (hosts.gpu_total > 0) against real Postgres and the real schedule():
// a create without a GPU goes to a host without one whenever one has room, even
// past a GPU host holding its warm snapshot; a fleet of GPU hosts only still
// places it; and a GPU host is never filled past its raw RAM, whatever the ratio.
//
// Fleet isolation as in scheduler.poolRamRatio.int.test.ts: a fresh
// secret_policy_v sentinel per case.

import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { schedule } from './scheduler';
import { K, resetConfig, setConfig } from './config';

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
                   metadata = ${pg!.json(md)}::jsonb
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
    expect((await schedule({ ...REQ, gpus: 1 }))?.hostId).toBe(gpu);
  });
});

describe('a GPU host never overcommits RAM', () => {
  dbTest('with ram_alloc_ratio 1.3 a CPU host takes 1.3x its RAM, a GPU host its raw RAM only', async () => {
    await setConfig(K.RAM_ALLOC_RATIO, 1.3, 'scheduler.gpuProtect.int');
    try {
      const REQ = { cpu: 1, diskGb: 10, minSecretPolicyV: freshFleet() };
      const gpu = await host({ gpus: 1 });
      expect(await schedule({ ...REQ, ramMb: RAM + 1, gpus: 1 })).toBeNull();
      expect((await schedule({ ...REQ, ramMb: RAM, gpus: 1 }))?.hostId).toBe(gpu);
      freshFleet();
      const cpu = await host();
      expect((await schedule({ ...REQ, minSecretPolicyV: policyV, ramMb: Math.floor(RAM * 1.3) }))?.hostId).toBe(cpu);
    } finally {
      await resetConfig(K.RAM_ALLOC_RATIO, 'scheduler.gpuProtect.int');
    }
  });
});
