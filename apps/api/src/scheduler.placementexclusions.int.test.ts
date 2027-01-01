// `{"error":"no capacity"}` is the only thing a caller ever sees when the
// scheduler finds nothing, and it is actively misleading for the exclusions
// that are not about capacity at all.
//
// Measured on a two-host rig: one host was cordoned `edge_down` because the
// edge probe used an address this control plane could not reach. The machine
// was healthy, idle and completely unschedulable, and every create answered
// "no capacity" — with nothing anywhere naming the cordon or its reason.
//
// Real Postgres, own fixtures, drives the REAL placementExclusions().
// Run: `bun test src/scheduler.placementexclusions.int.test.ts`
import { expect, beforeAll, afterAll, describe } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeHost } from './test/factories';
import { placementExclusions, type PlacementExclusionRequest } from './scheduler';

let pg: ReturnType<typeof postgres> | null = null;
const mine: string[] = [];

const host = async (metadata: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const id = await makeHost(pg!, { state: 'ready', region: 'wsg-excl-dc' });
  mine.push(id);
  await pg!`UPDATE hosts SET metadata = ${pg!.json(metadata as any)},
                             cpu_total = 8,
                             proxy_reachable = ${(extra.proxyReachable ?? true) as boolean}
             WHERE id = ${id}`;
  return id;
};

const reasonFor = async (id: string) => {
  const rows = await placementExclusions('wsg-excl-dc');
  return rows.find((r) => r.host_id === id)?.reason ?? null;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

describe('request-sized allocation exclusions', () => {
  const req = { cpu: 2, ramMb: 4096, diskGb: 20, gpus: 0, gpuType: null };
  const reason = async (id: string, request: PlacementExclusionRequest = req) =>
    (await placementExclusions(null, undefined, request)).find((r) => r.host_id === id)?.reason ?? null;
  const capacityHost = async () => {
    const id = await host({ cpu_used_pct: 5, mem_used_pct: 50 });
    await pg!`UPDATE hosts SET cpu_total = 240, ram_total_mb = 386303,
      disk_total_gb = 6000, gpu_total = 1 WHERE id = ${id}`;
    return id;
  };

  dbTest('three healthy hosts can have zero 4 GiB slots at the RAM reserve', async () => {
    for (let i = 0; i < 3; i++) {
      const id = await capacityHost();
      // 20% of physical RAM remains unallocated, but the 80% allowance is full.
      await pg!`UPDATE hosts SET ram_allocated_mb = 307200 WHERE id = ${id}`;
      expect(await reason(id)).toBe('ram_allocation_limit');
      expect(await reason(id, { ...req, ramMb: 1024 })).toBeNull();
    }
  });

  dbTest('an exact-fit request is not diagnosed as exhausted', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET ram_total_mb = 10000, ram_allocated_mb = 3904 WHERE id = ${id}`;
    expect(await reason(id)).toBeNull();
    expect(await reason(id, { ...req, ramMb: 4097 })).toBe('ram_allocation_limit');
  });

  dbTest('CPU, disk and GPU allocation limits retain their own reasons', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET cpu_allocated = 239 WHERE id = ${id}`;
    expect(await reason(id)).toBe('cpu_allocation_limit');
    await pg!`UPDATE hosts SET cpu_allocated = 0, disk_allocated_gb = 5981 WHERE id = ${id}`;
    expect(await reason(id)).toBe('disk_allocation_limit');
    await pg!`UPDATE hosts SET disk_allocated_gb = 0, gpu_allocated = 1 WHERE id = ${id}`;
    expect(await reason(id, { ...req, gpus: 1 })).toBe('gpu_allocation_limit');
  });

  dbTest('disk commitment is distinct from available allocation tickets', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET metadata = ${pg!.json({ cpu_used_pct: 5,
      diskUsage: { fsTotalBytes: 40 * 1073741824, fsAvailBytes: 40 * 1073741824 } })}
      WHERE id = ${id}`;
    expect(await reason(id)).toBe('disk_commitment_limit');
  });

  dbTest('pinned diagnostics inspect only the pinned host and use its raw RAM ceiling', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET ram_allocated_mb = 307200 WHERE id = ${id}`;
    expect(await reason(id, { ...req, pinnedHostId: id })).toBeNull();
    await pg!`UPDATE hosts SET ram_allocated_mb = 386000 WHERE id = ${id}`;
    const rows = await placementExclusions(null, undefined, { ...req, pinnedHostId: id });
    expect(rows).toEqual([{ host_id: id, reason: 'ram_allocation_limit', ram_allocated_mb: 386000, ram_limit_mb: 386303 }]);
  });

  dbTest('refusal retains the RAM counters even after host accounting recovers', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET ram_allocated_mb = 307200 WHERE id = ${id}`;
    const captured = (await placementExclusions('wsg-excl-dc', undefined, req)).find(r => r.host_id === id)!;
    expect(captured.reason).toBe('ram_allocation_limit');
    expect(captured.ram_allocated_mb).toBe(307200);
    expect(captured.ram_limit_mb).toBeCloseTo(386303 * 0.8);
    await pg!`UPDATE hosts SET ram_allocated_mb = 102400 WHERE id = ${id}`;
    expect(await reason(id)).toBeNull();
    expect(captured.ram_allocated_mb).toBe(307200);
  });

  dbTest('a host that cannot mount the volumes says so ahead of its RAM; one that can says RAM', async () => {
    const vol = { minVolV: 1, volFingerprint: 'f'.repeat(64) };
    const capable = await capacityHost();
    const incapable = await capacityHost();
    await pg!`UPDATE hosts SET ram_allocated_mb = 307200, vol_v = 1, vol_config_fingerprint = ${'f'.repeat(64)} WHERE id = ${capable}`;
    await pg!`UPDATE hosts SET ram_allocated_mb = 307200, vol_v = 0 WHERE id = ${incapable}`;
    expect(await reason(capable, { ...req, vol })).toBe('ram_allocation_limit');
    expect(await reason(incapable, { ...req, vol })).toBe('volume_host_unsupported');
    await pg!`UPDATE hosts SET vol_config_fingerprint = ${'e'.repeat(64)} WHERE id = ${capable}`;
    expect(await reason(capable, { ...req, vol })).toBe('volume_host_unsupported');
    expect(await reason(capable)).toBe('ram_allocation_limit');
  });

  dbTest('heartbeat diagnostics match the free and pinned placement windows', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET last_heartbeat = now() - interval '45 seconds' WHERE id = ${id}`;
    expect(await reason(id)).toBe('heartbeat_stale');
    expect(await reason(id, { ...req, pinnedHostId: id })).toBeNull();
  });

  dbTest('pinned hosts do not inherit free-placement health gates', async () => {
    const id = await capacityHost();
    await pg!`UPDATE hosts SET metadata = ${pg!.json({ cpu_used_pct: 5, mem_used_pct: 95,
      load1: 9999, diskUsage: { fsTotalBytes: 100, fsAvailBytes: 1 } })} WHERE id = ${id}`;
    expect(await reason(id)).toBe('memory_saturated');
    expect(await reason(id, { ...req, pinnedHostId: id })).toBeNull();
  });
});

afterAll(async () => {
  if (!pg) return;
  if (mine.length) await pg`DELETE FROM hosts WHERE id = ANY(${mine})`;
  await pg.end();
});

describe('placement exclusions name the reason', () => {
  dbTest('a cordon reports the reason that was recorded with it', async () => {
    const id = await host({ cordoned: 'true', cordonReason: 'edge_down', cpu_used_pct: 1 });
    expect(await reasonFor(id)).toBe('cordoned:edge_down');
  });

  dbTest('a cordon with no recorded reason still says it is cordoned', async () => {
    const id = await host({ cordoned: 'true', cpu_used_pct: 1 });
    expect(await reasonFor(id)).toBe('cordoned:unspecified');
  });

  dbTest('an unreachable host is named as unreachable, not as full', async () => {
    const id = await host({ cpu_used_pct: 1 }, { proxyReachable: false });
    expect(await reasonFor(id)).toBe('control_plane_cannot_reach_host_rpc');
  });

  dbTest('a genuinely saturated host still says so', async () => {
    const cpu = await host({ cpu_used_pct: 99 });
    expect(await reasonFor(cpu)).toBe('cpu_saturated');
    const disk = await host({ cpu_used_pct: 1, diskUsage: { fsTotalBytes: 100, fsAvailBytes: 1 } });
    expect(await reasonFor(disk)).toBe('disk_saturated');
    const load = await host({ cpu_used_pct: 1, load1: 99 });
    expect(await reasonFor(load)).toBe('load_saturated');
  });

  dbTest('a healthy host is never listed as excluded', async () => {
    const id = await host({ cpu_used_pct: 1, mem_used_pct: 1, load1: 0.1 });
    expect(await reasonFor(id)).toBeNull();
  });

  dbTest('the cordon is reported ahead of a stale capacity metric', async () => {
    // A host with NO cpu_used_pct at all is treated as saturated by the gate
    // (fail-closed at 100). The cordon is the operator-visible decision and is
    // what an operator has to act on, so it is the reason that gets reported.
    const id = await host({ cordoned: 'true', cordonReason: 'probation' });
    expect(await reasonFor(id)).toBe('cordoned:probation');
  });
});
