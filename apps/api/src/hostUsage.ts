// Sold vs used, per host pool, over time: the read side of host_util_samples
// (capacitySampler.ts sampleHostUtil). Served by /internal/admin/host-usage.json.
//
// The question it answers is the one every overcommit decision needs and
// nothing kept before: of the RAM and CPU a pool has SOLD, how much is in use,
// how close did the hosts come to the line where tenants stall, and what RAM
// ratio do those measurements support.

import { sql } from 'drizzle-orm';
import { cfgNumber, K } from './config';
import { cpuAllocRatio, hostRamRefusePct, ramAllocRatioFor } from './scheduler';
import { publicRegionForDatacenter } from './regions';

type Exec = { execute: (q: any) => Promise<any> };
const rows = (r: any): any[] => (Array.isArray(r) ? r : (r?.rows ?? []));
const num = (v: any): number | null => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v: number | null, d = 1): number | null => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

export const HOST_USAGE_MAX_HOURS = 24 * 90;

/** Bucket width for a window: 5 min up to 2 days, 1 h up to 30 days, 6 h past that. */
export function usageStepSeconds(hours: number): number {
  if (hours <= 48) return 300;
  if (hours <= 24 * 30) return 3600;
  return 6 * 3600;
}

export type UsagePoint = {
  ts: string;
  hosts: number;
  ram_physical_mb: number; ram_sold_mb: number; ram_used_mb: number; vm_declared_mb: number;
  /** Σ memory.current / Σ declared RAM over VMs with a fresh sample. */
  residency: number | null;
  /** host_mem_used_pct averaged over hosts; slice_pct is the WORST host in the bucket. */
  host_mem_used_pct: number | null; slice_pct_max: number | null; host_mem_used_pct_max: number | null;
  cpu_advertised: number; cpu_sold: number; cpu_used_pct: number | null; cpu_used_pct_max: number | null; vm_cpu_cores: number | null;
  running: number; stopped: number;
};

export type PoolUsageSummary = {
  samples: number;
  residency_p50: number | null; residency_p95: number | null;
  /** Worst VM seen: the per-host p90 and max of memory.current / declared RAM. */
  vm_residency_p90_max: number | null; vm_residency_max: number | null;
  ram_sold_ratio_now: number | null;          // RAM sold / physical, now (what ram_alloc_ratio caps)
  ram_used_pct_of_physical_p95: number | null;
  host_mem_used_pct_max: number | null;
  slice_pct_max: number | null;
  non_vm_pct_p95: number | null;              // host memory that is not guest RAM, % of physical
  configured_ram_ratio: number;
  /** Largest R with non_vm_p95 + R × residency_p95 × 100 ≤ host_ram_refuse_pct (config.ts's own rule). */
  supported_ram_ratio: number | null;
  cpu_sold_ratio_now: number | null;          // vCPU sold / vCPU advertised
  cpu_used_pct_p95: number | null; cpu_used_pct_max: number | null;
  configured_cpu_ratio: number;
};

export type PoolUsage = { region: string; pool: string; hosts_now: number; series: UsagePoint[]; summary: PoolUsageSummary };
export type HostUsageRow = {
  host_id: string; region: string; pool: string; ts: string;
  ram_physical_mb: number; ram_sold_mb: number; vm_used_mb: number; vm_declared_mb: number;
  residency: number | null; residency_p50: number | null; residency_p90: number | null; residency_max: number | null;
  mem_used_pct: number | null; slice_pct: number | null; cpu_used_pct: number | null;
  cpu_advertised: number; cpu_sold: number; vm_cpu_cores: number | null; running: number; stopped: number; vm_sampled: number;
  /** Which cold boots get the free page reporting balloon; null for an agent that does not say. */
  free_page_reporting: 'off' | 'root' | 'all' | null;
};
export type HostUsage = {
  generated_at: string; hours: number; step_seconds: number;
  thresholds: { host_ram_refuse_pct: number; vm_slice_refuse_pct: number };
  pools: PoolUsage[]; hosts: HostUsageRow[];
};

export function percentile(values: number[], p: number): number | null {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!v.length) return null;
  const i = (v.length - 1) * p;
  const lo = Math.floor(i), hi = Math.ceil(i);
  return v[lo] + (v[hi] - v[lo]) * (i - lo);
}

/** The RAM ratio a measured residency supports under config.ts's placement rule. */
export function supportedRamRatio(nonVmPct: number | null, residency: number | null, refusePct: number): number | null {
  if (residency == null || residency <= 0) return null;
  const room = refusePct - Math.max(0, nonVmPct ?? 0);
  if (room <= 0) return 0;
  return room / (residency * 100);
}

export function summarizePool(series: UsagePoint[], pool: string, refusePct: number): PoolUsageSummary {
  const last = series[series.length - 1];
  const res = series.map((p) => p.residency).filter((x): x is number => x != null);
  const nonVm = series
    .filter((p) => p.host_mem_used_pct != null && p.ram_physical_mb > 0)
    .map((p) => (p.host_mem_used_pct as number) - (100 * p.ram_used_mb) / p.ram_physical_mb);
  const usedPct = series.filter((p) => p.ram_physical_mb > 0).map((p) => (100 * p.ram_used_mb) / p.ram_physical_mb);
  const cpu = series.map((p) => p.cpu_used_pct).filter((x): x is number => x != null);
  const maxOf = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x != null); return v.length ? Math.max(...v) : null; };
  const resP95 = percentile(res, 0.95);
  const nonVmP95 = percentile(nonVm, 0.95);
  return {
    samples: series.length,
    residency_p50: round(percentile(res, 0.5), 3),
    residency_p95: round(resP95, 3),
    vm_residency_p90_max: null,
    vm_residency_max: null,
    ram_sold_ratio_now: last && last.ram_physical_mb > 0 ? round(last.ram_sold_mb / last.ram_physical_mb, 3) : null,
    ram_used_pct_of_physical_p95: round(percentile(usedPct, 0.95)),
    host_mem_used_pct_max: round(maxOf(series.map((p) => p.host_mem_used_pct_max))),
    slice_pct_max: round(maxOf(series.map((p) => p.slice_pct_max))),
    non_vm_pct_p95: round(nonVmP95),
    configured_ram_ratio: ramAllocRatioFor(pool),
    supported_ram_ratio: round(supportedRamRatio(nonVmP95, resP95, refusePct), 2),
    cpu_sold_ratio_now: last && last.cpu_advertised > 0 ? round(last.cpu_sold / last.cpu_advertised, 3) : null,
    cpu_used_pct_p95: round(percentile(cpu, 0.95)),
    cpu_used_pct_max: round(maxOf(series.map((p) => p.cpu_used_pct_max))),
    configured_cpu_ratio: cpuAllocRatio(),
  };
}

export async function loadHostUsage(ex: Exec, hoursIn: number, now = new Date()): Promise<HostUsage> {
  const hours = Math.min(HOST_USAGE_MAX_HOURS, Math.max(1, Math.floor(hoursIn) || 24));
  const step = usageStepSeconds(hours);
  const refusePct = hostRamRefusePct();
  // Per host per bucket first (a host sampled twice in an hour bucket counts
  // once, at its mean), then summed across hosts: a pool total is a sum of
  // hosts, a peak is the worst host.
  const [seriesRows, hostRows, vmRows] = await Promise.all([
    ex.execute(sql`
      WITH b AS (
        SELECT to_timestamp(floor(extract(epoch FROM ts) / ${step}) * ${step}) AS bucket, host_id, region, pool,
               avg(ram_total_mb) AS ram_total_mb, avg(ram_allocated_mb) AS ram_allocated_mb,
               avg(vm_used_mb) AS vm_used_mb, avg(vm_declared_mb) AS vm_declared_mb,
               avg(mem_used_pct) AS mem_used_pct, max(mem_used_pct) AS mem_used_pct_max, max(vm_slice_mem_pct) AS slice_max,
               avg(cpu_total) AS cpu_total, avg(cpu_allocated) AS cpu_allocated,
               avg(cpu_used_pct) AS cpu_used_pct, max(cpu_used_pct) AS cpu_used_pct_max, avg(vm_cpu_cores) AS vm_cpu_cores,
               avg(running) AS running, avg(stopped) AS stopped
          FROM host_util_samples
         WHERE ts > now() - make_interval(hours => ${hours})
         GROUP BY 1, 2, 3, 4
      )
      SELECT bucket, region, pool, count(*)::int AS hosts,
             sum(ram_total_mb) AS ram_total_mb, sum(ram_allocated_mb) AS ram_allocated_mb,
             sum(vm_used_mb) AS vm_used_mb, sum(vm_declared_mb) AS vm_declared_mb,
             avg(mem_used_pct) AS mem_used_pct, max(mem_used_pct_max) AS mem_used_pct_max, max(slice_max) AS slice_max,
             sum(cpu_total) AS cpu_total, sum(cpu_allocated) AS cpu_allocated,
             avg(cpu_used_pct) AS cpu_used_pct, max(cpu_used_pct_max) AS cpu_used_pct_max, sum(vm_cpu_cores) AS vm_cpu_cores,
             sum(running) AS running, sum(stopped) AS stopped
        FROM b GROUP BY 1, 2, 3 ORDER BY 2, 3, 1`),
    // The host's free page reporting mode (host-agent register metadata,
    // live_resize.go freePageReportingMode) beside its latest sample, so a
    // canary host can be compared with the rest on one table.
    ex.execute(sql`
      SELECT DISTINCT ON (u.host_id) u.*,
             CASE WHEN h.metadata->>'freePageReporting' IN ('off', 'root', 'all')
                  THEN h.metadata->>'freePageReporting' END AS free_page_reporting
        FROM host_util_samples u LEFT JOIN hosts h ON h.id = u.host_id
       WHERE u.ts > now() - interval '15 minutes'
       ORDER BY u.host_id, u.ts DESC`),
    ex.execute(sql`
      SELECT region, pool, max(residency_p90) AS p90_max, max(residency_max) AS max
        FROM host_util_samples WHERE ts > now() - make_interval(hours => ${hours})
       GROUP BY 1, 2`),
  ]);
  const regionOf = (r: string) => publicRegionForDatacenter(r) ?? r;
  const pools = new Map<string, PoolUsage>();
  for (const r of rows(seriesRows)) {
    const region = regionOf(String(r.region)), pool = String(r.pool), key = `${region}/${pool}`;
    if (!pools.has(key)) pools.set(key, { region, pool, hosts_now: 0, series: [], summary: null as any });
    const declared = Number(r.vm_declared_mb) || 0;
    pools.get(key)!.series.push({
      ts: new Date(r.bucket).toISOString(),
      hosts: Number(r.hosts),
      ram_physical_mb: Math.round(Number(r.ram_total_mb) || 0),
      ram_sold_mb: Math.round(Number(r.ram_allocated_mb) || 0),
      ram_used_mb: Math.round(Number(r.vm_used_mb) || 0),
      vm_declared_mb: Math.round(declared),
      residency: declared > 0 ? round((Number(r.vm_used_mb) || 0) / declared, 3) : null,
      host_mem_used_pct: round(num(r.mem_used_pct)),
      host_mem_used_pct_max: round(num(r.mem_used_pct_max)),
      slice_pct_max: round(num(r.slice_max)),
      cpu_advertised: Math.round(Number(r.cpu_total) || 0),
      cpu_sold: Math.round(Number(r.cpu_allocated) || 0),
      cpu_used_pct: round(num(r.cpu_used_pct)),
      cpu_used_pct_max: round(num(r.cpu_used_pct_max)),
      vm_cpu_cores: round(num(r.vm_cpu_cores)),
      running: Math.round(Number(r.running) || 0),
      stopped: Math.round(Number(r.stopped) || 0),
    });
  }
  const vmWorst = new Map<string, { p90: number | null; max: number | null }>();
  for (const r of rows(vmRows)) vmWorst.set(`${regionOf(String(r.region))}/${r.pool}`, { p90: round(num(r.p90_max), 3), max: round(num(r.max), 3) });
  const hosts: HostUsageRow[] = rows(hostRows).map((h) => {
    const declared = Number(h.vm_declared_mb) || 0;
    return {
      host_id: String(h.host_id), region: regionOf(String(h.region)), pool: String(h.pool), ts: new Date(h.ts).toISOString(),
      ram_physical_mb: Number(h.ram_total_mb), ram_sold_mb: Number(h.ram_allocated_mb),
      vm_used_mb: Number(h.vm_used_mb), vm_declared_mb: declared,
      residency: declared > 0 ? round(Number(h.vm_used_mb) / declared, 3) : null,
      residency_p50: round(num(h.residency_p50), 3), residency_p90: round(num(h.residency_p90), 3), residency_max: round(num(h.residency_max), 3),
      mem_used_pct: round(num(h.mem_used_pct)), slice_pct: round(num(h.vm_slice_mem_pct)), cpu_used_pct: round(num(h.cpu_used_pct)),
      cpu_advertised: Number(h.cpu_total), cpu_sold: Number(h.cpu_allocated), vm_cpu_cores: round(num(h.vm_cpu_cores)),
      running: Number(h.running), stopped: Number(h.stopped), vm_sampled: Number(h.vm_sampled),
      free_page_reporting: h.free_page_reporting ?? null,
    };
  });
  for (const [key, p] of pools) {
    p.summary = summarizePool(p.series, p.pool, refusePct);
    const w = vmWorst.get(key);
    p.summary.vm_residency_p90_max = w?.p90 ?? null;
    p.summary.vm_residency_max = w?.max ?? null;
    p.hosts_now = hosts.filter((h) => `${h.region}/${h.pool}` === key).length;
  }
  return {
    generated_at: now.toISOString(), hours, step_seconds: step,
    thresholds: { host_ram_refuse_pct: refusePct, vm_slice_refuse_pct: cfgNumber(K.VM_SLICE_REFUSE_PCT) },
    pools: [...pools.values()].sort((a, b) => `${a.region}/${a.pool}`.localeCompare(`${b.region}/${b.pool}`)),
    hosts: hosts.sort((a, b) => `${a.region}/${a.pool}/${a.host_id}`.localeCompare(`${b.region}/${b.pool}/${b.host_id}`)),
  };
}
