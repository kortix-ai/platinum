// The effective org pool: min(configured pool, the org's share of the region),
// never below one host. Prod 2026-11-02: one org's pool, sized in isolation,
// filled the shared eu-west fleet; the share ceiling bounds any org to
// limits.org_max_fleet_share_pct of the hardware whatever its tier says.

import { test, expect, mock, beforeAll } from 'bun:test';

let cfgRows: Array<{ key: string; value: unknown }> = [];
let hostRows: any[] = [];
mock.module('./db/client', () => {
  const chain: any = { from() { return Promise.resolve(cfgRows); } };
  return { db: { select: () => chain, execute: async () => hostRows }, sql: (s: any) => s, url: '' };
});

const { loadConfig } = await import('./config');
const { regionSupply, resetRegionSupplyCache, shareCeiling, effectiveOrgPool, poolExceededBody } = await import('./orgPool');

const ORG = 'org_pool_share_test';
const host = (pool = 'general') => ({ pool, cpu_total: 240, ram_total_mb: 386303, disk_total_gb: 3500 });

beforeAll(async () => {
  cfgRows = [
    { key: 'overcommit.ram_alloc_ratio', value: 1.3 },
    { key: 'limits.org_overrides', value: { [ORG]: { tier: 'ultra' } } },
  ];
  await loadConfig();
});

test('the 2026-11-02 region: an ultra org (2 TB pool) is held to 40% of 5 hosts', async () => {
  hostRows = Array.from({ length: 5 }, () => host());
  resetRegionSupplyCache();
  const supply = await regionSupply();
  expect(supply!.ramMb).toBe(5 * Math.floor(386303 * 1.3));
  const p = effectiveOrgPool(ORG, supply);
  expect(p.configured.maxTotalRamMb).toBe(2097152);
  expect(p.maxTotalRamMb).toBe(Math.floor((5 * Math.floor(386303 * 1.3) * 40) / 100));   // 1004 GB, not 2 TB
  expect(p.maxTotalCpu).toBe(480);                                                       // 40% of 1200 vCPU
});

test('never below one host; in a one-host region the ceiling is the whole region, so it does not bind', () => {
  const one = { cpu: 240, ramMb: 502193, diskGb: 3500, gpus: 0, maxHost: { cpu: 240, ramMb: 502193, diskGb: 3500, gpus: 0 }, hosts: 1 };
  expect(shareCeiling(one, 'ramMb', 40)).toBeNull();
  const two = { cpu: 480, ramMb: 1004386, diskGb: 7000, gpus: 0, maxHost: { cpu: 240, ramMb: 502193, diskGb: 3500, gpus: 0 }, hosts: 2 };
  expect(shareCeiling(two, 'ramMb', 40)).toBe(502193);
});

test('a configured pool below the ceiling is enforced as written', () => {
  const supply = { cpu: 1200, ramMb: 2510965, diskGb: 17500, gpus: 0, maxHost: { cpu: 240, ramMb: 502193, diskGb: 3500, gpus: 0 }, hosts: 5 };
  cfgRows = [{ key: 'limits.org_overrides', value: { [ORG]: { tier: 'pro' } } }];
  return loadConfig().then(() => {
    const p = effectiveOrgPool(ORG, supply);
    expect(p).toMatchObject({ maxTotalCpu: 128, maxTotalRamMb: 262144, maxTotalDiskGb: 2000 });
  });
});

test('no supply known (no ready host, or the read failed): the configured pool still applies, still finite', () => {
  expect(shareCeiling(null, 'cpu')).toBeNull();
  const p = effectiveOrgPool(ORG, null);
  expect(p.maxTotalCpu).toBeGreaterThan(0);
});

test('the 429 body names the share ceiling when it is what binds', () => {
  const b = poolExceededBody({ resource: 'ram_mb', used: 1_000_000, adding: 12288, cap: 1_004_386, configured: 2_097_152, share_ceiling: 1_004_386 });
  expect(b.code).toBe('pool_exceeded');
  expect(b.error).toContain("this org's share of the region");
});

// A background refresh (regionSupply `ahead`) that fails keeps the entry it was
// refreshing: storing its null would drop the share ceiling for a whole TTL.
test('a failed background supply read keeps the cached supply', async () => {
  resetRegionSupplyCache();
  const good = { execute: async () => [{ pool: 'general', cpu_total: 64, ram_total_mb: 65536, disk_total_gb: 2000 }] };
  const failing = { execute: async () => { throw new Error('connection dropped'); } };
  const t0 = 1_000_000;
  const first = await regionSupply(good as any, t0);
  expect(first?.hosts).toBe(1);
  // Past half the TTL: answered from the entry, and a background read is sent (it fails).
  const answered = await regionSupply(failing as any, t0 + 20_000, true);
  expect(answered?.hosts).toBe(1);
  await new Promise((res) => setTimeout(res, 10));
  // Still the good entry, inside its TTL.
  expect((await regionSupply(failing as any, t0 + 25_000))?.hosts).toBe(1);
  resetRegionSupplyCache();
});

// scheduler.ts NO RAM OVERCOMMIT ON A GPU HOST: placement sells a GPU host's raw
// RAM only, so its supply (and the share ceiling built on it) is that, not ×1.3.
test('a GPU host supplies its raw RAM only, whatever the ratio', async () => {
  cfgRows = [{ key: 'overcommit.ram_alloc_ratio', value: 1.3 }];
  await loadConfig();
  hostRows = [host(), { ...host(), ram_total_mb: 1_031_000, gpu_total: 8 }];
  resetRegionSupplyCache();
  const supply = await regionSupply();
  expect(supply!.ramMb).toBe(Math.floor(386303 * 1.3) + 1_031_000);
  expect(supply!.maxHost.ramMb).toBe(1_031_000);
  resetRegionSupplyCache();
});

test('GPUs: the configured limit holds on a small fleet, no share of the region cuts it', async () => {
  const cap = async (org: Record<string, unknown>, ...gpuHosts: number[]) => {
    cfgRows = [{ key: 'limits.org_overrides', value: { [ORG]: org } }];
    await loadConfig();
    hostRows = [host(), ...gpuHosts.map((gpu_total) => ({ ...host(), gpu_total }))];
    resetRegionSupplyCache();
    return effectiveOrgPool(ORG, await regionSupply()).maxTotalGpus;
  };
  expect(await cap({}, 1, 1)).toBe(2);                    // 40% of 2 hosts x 1 GPU would be 1
  expect(await cap({ maxTotalGpus: 3 }, 1, 1, 1)).toBe(3);
  expect(await cap({ tier: 'ultra' }, 8, 8)).toBe(32);
  expect(await cap({})).toBe(2);                          // no GPU host: the host check answers
  resetRegionSupplyCache();
});
