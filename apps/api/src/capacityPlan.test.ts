// The capacity plan on the prod shape of 2026-11-02: 5 general hosts of
// 240 vCPU / 386303 MB at ram_alloc_ratio 1.3 (502194 MB each), one org that
// spilled 1.3 TB onto them, the others at their usual use.

import { test, expect } from 'bun:test';
import { computeCapacityPlan, percentile, slope, DEFAULT_PLAN_PARAMS, type PlanHost, type PlanSample, type PlanOrg } from './capacityPlan';

const GB = 1024;
const host = (pool: string, over: Partial<PlanHost> = {}): PlanHost => ({
  region: 'eu-west', pool, ready: true,
  cpuTotal: 240, ramTotalMb: 386303, diskTotalGb: 3500,
  cpuAllocated: 150, ramAllocatedMb: 300 * GB, diskAllocatedGb: 1000, ...over,
});
const params = { ...DEFAULT_PLAN_PARAMS, ramRatioFor: (p: string) => (p === 'fast' ? 1.75 : 1.3), cpuRatioFor: () => 1 };
// The world before 2026-11-02: no share ceiling, an org's pool as written.
const noShare = { ...params, fleetSharePct: 100 };
const NOW = new Date('2026-11-02T22:00:00Z');

/** One sample per hour for `hours` hours back from NOW, value from fn(hourIndex). */
function series(orgId: string, pool: string, hours: number, fn: (i: number) => { cpu: number; ramGb: number }): PlanSample[] {
  return Array.from({ length: hours }, (_, i) => {
    const v = fn(i);
    return {
      ts: new Date(NOW.getTime() - (hours - 1 - i) * 3600_000).toISOString(),
      region: 'eu-west', pool, orgId, cpu: v.cpu, ramMb: v.ramGb * GB, diskGb: v.cpu * 10,
    };
  });
}
const org = (orgId: string, ramGb: number, cpu: number, over: Partial<PlanOrg> = {}): PlanOrg => ({
  orgId, name: orgId, tier: 'enterprise', cap: { cpu, ramMb: ramGb * GB, diskGb: 16000 }, denials1h: 0, ...over,
});

test('the 2026-11-02 fleet: an uncapped CI org drives it past supply → critical, hosts to buy', () => {
  const hosts = Array.from({ length: 5 }, () => host('general'));
  const samples = [
    ...series('org_ci', 'general', 24 * 7, (i) => ({ cpu: 300, ramGb: i % 24 === 20 ? 1312 : 400 })),
    ...series('org_kortix', 'general', 24 * 7, () => ({ cpu: 300, ramGb: 756 })),
    ...series('org_kortix_dev', 'general', 24 * 7, () => ({ cpu: 150, ramGb: 334 })),
  ];
  // Before the fix the CI org's pool was "unlimited": model that as a cap above any use.
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, samples, params: noShare,
    orgs: [org('org_ci', 100_000, 100_000), org('org_kortix', 100_000, 100_000), org('org_kortix_dev', 100_000, 100_000)],
  });
  const general = plan.pools.find((p) => p.pool === 'general')!;
  expect(general.supply.ramMb).toBe(Math.floor(5 * 386303 * 1.3));
  expect(Math.round(general.demand.peak.ramMb / GB)).toBe(1312 + 756 + 334);
  // required = 2402 GB × 1.25 = 3003 GB against 2452 GB: 551 GB short, 2 hosts of 490 GB.
  // (Until 2026-11-09 a spare host was added on top, which made it 3.)
  expect(general.hosts_to_buy).toBe(2);
  expect(general.status).toBe('buy');
  expect(plan.buy.hosts).toBe(2);
  expect(plan.buy.summary).toContain('2 × 240 vCPU / 377 GB RAM / 3500 GB disk for eu-west/general');
});

test('the same week with the CI org capped at 1 TB: its demand is cut to its cap', () => {
  const hosts = Array.from({ length: 5 }, () => host('general'));
  const samples = [
    ...series('org_ci', 'general', 24 * 7, (i) => ({ cpu: 300, ramGb: i % 24 === 20 ? 1312 : 400 })),
    ...series('org_kortix', 'general', 24 * 7, () => ({ cpu: 300, ramGb: 756 })),
  ];
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, samples, params: noShare,
    orgs: [org('org_ci', 1024, 384), org('org_kortix', 1280, 640)],
  });
  const general = plan.pools.find((p) => p.pool === 'general')!;
  expect(Math.round(general.demand.peak_uncapped.ramMb / GB)).toBe(1312 + 756);
  expect(Math.round(general.demand.peak.ramMb / GB)).toBe(1024 + 756);
  const ci = plan.orgs.find((o) => o.org_id === 'org_ci')!;
  // Its recorded peak still shows what it took, and that this is past its cap.
  expect(Math.round(ci.peak.ramMb / GB)).toBe(1312);
  expect(ci.near_cap).toBe(true);
  expect(ci.peak_cap_pct).toBeGreaterThan(100);
  // The suggested cap rounds peak × 1.35 up to whole 64 GB and 16 vCPU steps.
  expect(ci.suggested_cap.ramMb).toBe(Math.ceil((1312 * GB * 1.35) / 65536) * 65536);
  expect(ci.suggested_cap.cpu).toBe(Math.ceil((300 * 1.35) / 16) * 16);
  // Committed = Σ caps of the active orgs; overbooking = committed / supply.
  expect(plan.committed.ramMb).toBe((1024 + 1280) * GB);
  expect(plan.overbooking.ram).toBe(Math.round((100 * 2304 * GB) / general.supply.ramMb) / 100);
});

test('room to spare → ok and nothing to buy; a rising trend inside the lead time → buy', () => {
  const hosts = Array.from({ length: 5 }, () => host('general', { ramAllocatedMb: 200 * GB, cpuAllocated: 60 }));
  const flat = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params: noShare,
    samples: series('org_a', 'general', 24 * 7, () => ({ cpu: 100, ramGb: 500 })),
    orgs: [org('org_a', 1024, 512)],
  });
  expect(flat.pools[0].status).toBe('ok');
  expect(flat.pools[0].hosts_to_buy).toBe(0);
  expect(flat.pools[0].days_to_full).toBeNull();
  expect(flat.buy).toEqual({ hosts: 0, summary: 'no hosts to buy' });

  // +200 GB a day: 500 → 1700 GB over 7 days. Full (supply / 1.25 = 1962 GB) in ~1.3 days.
  const rising = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params: noShare,
    samples: series('org_a', 'general', 24 * 7, (i) => ({ cpu: 100, ramGb: 500 + Math.floor(i / 24) * 200 })),
    orgs: [org('org_a', 4096, 2048)],
  });
  expect(rising.pools[0].days_to_full).not.toBeNull();
  expect(rising.pools[0].days_to_full!).toBeLessThan(DEFAULT_PLAN_PARAMS.leadDays);
  expect(rising.pools[0].status).toBe('buy');
});

test('allocated now past 90% of supply is critical even when the peak fits', () => {
  const hosts = [host('general', { ramAllocatedMb: Math.floor(386303 * 1.3 * 0.95) })];
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params,
    samples: series('org_a', 'general', 48, () => ({ cpu: 10, ramGb: 50 })),
    orgs: [org('org_a', 1024, 512)],
  });
  expect(plan.pools[0].status).toBe('critical');
  expect(plan.status).toBe('critical');
});

test('a dedicated pool is planned with its own ratio; a pool without samples is no_data', () => {
  const hosts = [host('fast', { cpuTotal: 80, ramTotalMb: 190719 }), host('general')];
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params,
    samples: series('org_ci', 'fast', 24, () => ({ cpu: 70, ramGb: 300 })),
    orgs: [org('org_ci', 1024, 384)],
  });
  const fast = plan.pools.find((p) => p.pool === 'fast')!;
  expect(fast.supply.ramMb).toBe(Math.floor(190719 * 1.75));
  expect(plan.pools.find((p) => p.pool === 'general')!.status).toBe('no_data');
});

test('samples older than the window are ignored; orgs with denials but no samples are listed', () => {
  const old = series('org_old', 'general', 24, () => ({ cpu: 999, ramGb: 9999 }))
    .map((s) => ({ ...s, ts: new Date(new Date(s.ts).getTime() - 30 * 86_400_000).toISOString() }));
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts: [host('general')], params, samples: old,
    orgs: [org('org_old', 1024, 512), org('org_denied', 64, 16, { denials1h: 12 })],
  });
  expect(plan.orgs.map((o) => o.org_id)).toEqual(['org_denied']);
  expect(plan.orgs[0].denials_1h).toBe(12);
});

test('percentile and slope', () => {
  expect(percentile([], 95)).toBe(0);
  expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 95)).toBe(95);
  expect(slope([0, 1], [0, 1])).toBeNull();
  expect(slope([0, 1, 2, 3], [10, 12, 14, 16])).toBe(2);
});

test('NO ORG TAKES THE REGION: the 40% share ceiling clamps any pool above it, and the plan says so', () => {
  const hosts = Array.from({ length: 5 }, () => host('general'));
  const supplyMb = 5 * Math.floor(386303 * 1.3);
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params,
    samples: series('org_ci', 'general', 24 * 7, (i) => ({ cpu: 300, ramGb: i % 24 === 20 ? 1312 : 400 })),
    // An internal org with a huge pool: the ceiling, not the tier, binds.
    orgs: [org('org_ci', 100_000, 100_000, { tier: 'ultra' })],
  });
  const ci = plan.orgs[0];
  expect(ci.configured_cap.ramMb).toBe(100_000 * GB);
  expect(ci.share_ceiling.ramMb).toBe(Math.floor(supplyMb * 0.4));
  expect(ci.cap.ramMb).toBe(Math.floor(supplyMb * 0.4));
  expect(ci.clamped).toBe(true);
  // Its demand on the fleet is cut at the ceiling: 40% of supply, not 1312 GB.
  expect(plan.pools[0].demand.peak.ramMb).toBe(Math.floor(supplyMb * 0.4));
  expect(plan.findings.some((f) => f.key === 'clamped:org_ci' && f.severity === 'info')).toBe(true);
});

test('the ceiling is never below one host, and in a one-host region it does not bind', () => {
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts: [host('general')], params,
    samples: series('org_a', 'general', 24, () => ({ cpu: 10, ramGb: 50 })),
    orgs: [org('org_a', 100_000, 100_000)],
  });
  expect(plan.orgs[0].share_ceiling.ramMb).toBe(Math.floor(386303 * 1.3));
  expect(plan.orgs[0].clamped).toBe(false);
  expect(plan.orgs[0].cap.ramMb).toBe(100_000 * GB);
});

test('findings: critical pools first, then buy, then information', () => {
  const hosts = Array.from({ length: 5 }, () => host('general'));
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params: noShare,
    samples: [
      ...series('org_ci', 'general', 24 * 7, (i) => ({ cpu: 300, ramGb: i % 24 === 20 ? 1312 : 400 })),
      ...series('org_kortix', 'general', 24 * 7, () => ({ cpu: 300, ramGb: 756 })),
      ...series('org_kortix_dev', 'general', 24 * 7, () => ({ cpu: 150, ramGb: 334 })),
    ],
    orgs: [org('org_ci', 1024, 384, { denials1h: 5 }), org('org_kortix', 2048, 640), org('org_kortix_dev', 1024, 256)],
  });
  expect(plan.findings[0]).toMatchObject({ severity: 'warning', key: 'pool_buy:general' });
  expect(plan.findings.find((f) => f.key === 'overbooked')).toMatchObject({ severity: 'info' });
  expect(plan.findings.find((f) => f.key === 'capped:org_ci')!.message).toContain('capped out instead of taking the region');
});

// 2026-11-09: the admin panel said "OVER CAPACITY · 5 hosts to buy" on every tab
// while the fleet sat at 27% RAM sold. Three of the five came from rules below.
test('a one-host pool at low use is ok: a missing spare host is information, not "buy"', () => {
  // us-east on 2026-11-09: one 160 vCPU host, 7-day peak 148 GB of 655 GB, 6% allocated now.
  const hosts = [host('general', { cpuTotal: 160, ramTotalMb: 515628, cpuAllocated: 10, ramAllocatedMb: 20 * GB })];
  const plan = computeCapacityPlan({
    region: 'us-east', now: NOW, hosts, params,
    samples: series('org_a', 'general', 24 * 7, (i) => ({ cpu: i === 50 ? 72 : 10, ramGb: i === 50 ? 148 : 20 })).map((x) => ({ ...x, region: 'us-east' })),
    orgs: [org('org_a', 1024, 512)],
  });
  expect(plan.pools[0].status).toBe('ok');
  expect(plan.pools[0].hosts_to_buy).toBe(0);
  expect(plan.pools[0].no_spare_host).toBe(true);
  expect(plan.status).toBe('ok');
  expect(plan.buy.hosts).toBe(0);
  expect(plan.findings.find((f) => f.key === 'no_spare:general')).toMatchObject({ severity: 'info' });
  expect(plan.findings.some((f) => f.severity !== 'info')).toBe(false);
});

test('a 7-day peak above today\'s supply is "buy", not "critical", while allocation now is low', () => {
  // eu-west/fast on 2026-11-09: one 80 vCPU host at 65% now; the 11-03 peak (106 vCPU) ran on an older, bigger host.
  const hosts = [host('fast', { cpuTotal: 80, ramTotalMb: 190719, cpuAllocated: 52, ramAllocatedMb: 184 * GB })];
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params,
    samples: series('org_ci', 'fast', 24 * 7, (i) => ({ cpu: i === 30 ? 106 : 40, ramGb: i === 30 ? 280 : 120 })),
    orgs: [org('org_ci', 4096, 2048)],
  });
  const fast = plan.pools[0];
  expect(fast.utilization_now_pct).toBeLessThan(DEFAULT_PLAN_PARAMS.criticalPct);
  expect(fast.status).toBe('buy');
  expect(fast.reason).toContain('the 7-day peak passed supply');
  // 106 vCPU × 1.25 = 133 against 80: one more 80 vCPU host.
  expect(fast.hosts_to_buy).toBe(1);
  expect(plan.status).toBe('buy');
});

test('an archived org: its past use is still demand, but it is not listed and holds no limit', () => {
  const hosts = Array.from({ length: 2 }, () => host('general', { ramAllocatedMb: 100 * GB, cpuAllocated: 40 }));
  const plan = computeCapacityPlan({
    region: 'eu-west', now: NOW, hosts, params: noShare,
    samples: [
      ...series('org_live', 'general', 24 * 7, () => ({ cpu: 40, ramGb: 100 })),
      ...series('org_gone', 'general', 24 * 7, () => ({ cpu: 4, ramGb: 8 })),
    ],
    orgs: [org('org_live', 1024, 512), org('org_gone', 8, 4, { archived: true })],
  });
  expect(Math.round(plan.pools[0].demand.peak.ramMb / GB)).toBe(108);
  expect(plan.orgs.map((o) => o.org_id)).toEqual(['org_live']);
  expect(plan.committed.ramMb).toBe(1024 * GB);
});

test('a GPU host supplies its raw RAM only: its ratio is at most 1, as placement sells it', () => {
  // scheduler.ts ramAllocRatioFor, with the general ratio 1.3.
  const gpuParams = { ...noShare, ramRatioFor: (_p: string, g?: number | null) => ((g ?? 0) > 0 ? Math.min(1.3, 1) : 1.3) };
  const gpuHost = host('general', { cpuTotal: 128, ramTotalMb: 1_031_000, diskTotalGb: 7000, gpuTotal: 8 });
  const mixed = computeCapacityPlan({ region: 'eu-west', now: NOW, hosts: [host('general'), host('general'), gpuHost], samples: [], orgs: [], params: gpuParams });
  const general = mixed.pools.find((p) => p.pool === 'general')!;
  expect(general.supply.ramMb).toBe(Math.floor(2 * 386303 * 1.3 + 1_031_000 * 1));
  // The host to buy for CPU demand is the common host without a GPU.
  expect(general.host_shape).toEqual({ cpu: 240, ramMb: 386303, diskGb: 3500 });
  // Without GPU hosts the sum is the one it always was.
  const plain = computeCapacityPlan({ region: 'eu-west', now: NOW, hosts: [host('general'), host('general')], samples: [], orgs: [], params: gpuParams });
  expect(plain.pools[0]!.supply.ramMb).toBe(Math.floor(2 * 386303 * 1.3));
  // A pool of GPU hosts only: raw RAM.
  const gpuOnly = computeCapacityPlan({ region: 'eu-west', now: NOW, hosts: [gpuHost], samples: [], orgs: [], params: gpuParams });
  expect(gpuOnly.pools[0]!.supply.ramMb).toBe(1_031_000);
});
