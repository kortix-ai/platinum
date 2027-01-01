import type { RegionReply } from './regionFanout';

type Row = Record<string, any>;
export type RegionalCapacity = {
  now: string;
  sourceVersion: string;
  hostSourceVersions: string[];
  stats?: Record<string, number>;
  cluster: Record<string, number | null>;
  hosts: Row[];
  recent_no_capacity: Row[];
  rejection_summary?: { last_hour: number; last_hour_exact: boolean; last_5_min: number; last_5_min_exact: boolean };
  hourly_created: Array<{ hour: string | Date; n: number }>;
  recommendation: { action: string; reason: string };
};

const totals = ['cpu_total', 'cpu_allocated', 'ram_total_mb', 'ram_allocated_mb',
  'disk_total_gb', 'disk_allocated_gb', 'running_sbx', 'warm_pool_current'] as const;
const hostNumbers = ['cpuTotal', 'cpuAllocated', 'ramTotalMb', 'ramAllocatedMb', 'diskTotalGb', 'diskAllocatedGb'];
const nonnegative = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

// An older or malformed peer must show as unavailable, never as zero capacity.
export function pickRegionalCapacity(body: any): RegionalCapacity[] {
  const cc = body?.cluster;
  if (!cc || !totals.every(k => nonnegative(cc[k]))
    || !['hosts_total', 'hosts_ready', 'std_ram_mb', 'std_cpu'].every(k => nonnegative(cc[k]))
    || !Number.isFinite(cc.headroom_std)
    || !(cc.mem_refuse_pct === null || nonnegative(cc.mem_refuse_pct))
    || (body.stats !== undefined && (!body.stats || Array.isArray(body.stats)
      || typeof body.stats !== 'object' || !Object.values(body.stats).every(nonnegative)))
    || !Array.isArray(body.hosts) || !body.hosts.every((h: any) => h && typeof h.id === 'string'
      && hostNumbers.every(k => nonnegative(h[k]))
      && ['cpuUsedPct', 'memUsedPct'].every(k => h[k] == null || nonnegative(h[k])))
    || !Array.isArray(body.hourly_created) || !body.hourly_created.every((p: any) => p
      && nonnegative(p.n) && Number.isFinite(new Date(p.hour).getTime()))
    || !['ok', 'consider', 'buy_now'].includes(body.recommendation?.action)
    || typeof body.recommendation?.reason !== 'string') {
    throw new Error('invalid regional capacity');
  }
  return [body];
}

/** Aggregate regional inventory, keeping thresholds attached to their hosts.
 * Audit events are global: retain the local rejection list exactly once.
 * Headroom is summed within regional boundaries, never pooled across oceans.
 */
export function mergeRegionalCapacity(local: RegionalCapacity, replies: RegionReply[], localRegion: string) {
  const capacities = [
    { region: localRegion, data: local },
    ...replies.filter(r => r.ok).map(r => ({ region: r.region, data: r.rows[0] as RegionalCapacity })),
  ];
  const seen = new Set<string>();
  const hosts = capacities.flatMap<Row>(({ data }) => data.hosts.flatMap(h => {
    if (seen.has(h.id)) return [];
    seen.add(h.id);
    return [{ ...h, memRefusePct: data.cluster.mem_refuse_pct }];
  })).sort((a, b) => {
    const ramPct = (h: Row) => h.ramTotalMb ? h.ramAllocatedMb / h.ramTotalMb : 0;
    return ramPct(b) - ramPct(a) || String(a.id).localeCompare(String(b.id));
  });
  const cluster = { ...local.cluster };
  for (const key of totals) cluster[key] = capacities.reduce((sum, r) => sum + (r.data.cluster[key] ?? 0), 0);
  // Use the deduplicated inventory for physical resource totals.
  for (const [key, field] of [['cpu_total', 'cpuTotal'], ['cpu_allocated', 'cpuAllocated'],
    ['ram_total_mb', 'ramTotalMb'], ['ram_allocated_mb', 'ramAllocatedMb'],
    ['disk_total_gb', 'diskTotalGb'], ['disk_allocated_gb', 'diskAllocatedGb']]) {
    cluster[key] = hosts.reduce((sum, h) => sum + (h[field] ?? 0), 0);
  }
  cluster.hosts_total = hosts.length;
  cluster.hosts_ready = hosts.filter(h => h.state === 'ready').length;
  for (const resource of ['cpu', 'ram']) {
    const total = cluster[resource === 'ram' ? 'ram_total_mb' : 'cpu_total'] ?? 0;
    const allocated = cluster[resource === 'ram' ? 'ram_allocated_mb' : 'cpu_allocated'] ?? 0;
    cluster[`${resource}_pct`] = total ? Math.round(100 * allocated / total) : 0;
  }
  for (const [field, prefix] of [['cpuUsedPct', 'cpu'], ['memUsedPct', 'mem']]) {
    const values = hosts.map(h => h[field]).filter(n => typeof n === 'number' && Number.isFinite(n));
    cluster[`${prefix}_used_pct_avg`] = values.length ? Math.round(values.reduce((a, b) => a + b, 0) / values.length) : null;
    cluster[`${prefix}_used_pct_max`] = values.length ? Math.max(...values) : null;
  }
  const sameStandard = capacities.every(r => r.data.cluster.std_ram_mb === local.cluster.std_ram_mb
    && r.data.cluster.std_cpu === local.cluster.std_cpu);
  cluster.headroom_std = sameStandard
    ? capacities.reduce((sum, r) => sum + Math.max(0, r.data.cluster.headroom_std ?? 0), 0) : null;
  cluster.mem_refuse_pct = capacities.every(r => r.data.cluster.mem_refuse_pct === local.cluster.mem_refuse_pct)
    ? local.cluster.mem_refuse_pct : null;

  const hourly = new Map<string, number>();
  for (const { data } of capacities) for (const p of data.hourly_created) {
    const hour = new Date(p.hour).toISOString();
    hourly.set(hour, (hourly.get(hour) ?? 0) + p.n);
  }
  const priority: Record<string, number> = { ok: 0, consider: 1, buy_now: 2 };
  const worst = capacities.reduce((a, b) => priority[b.data.recommendation.action] > priority[a.data.recommendation.action] ? b : a);
  const recommendation = { ...worst.data.recommendation };
  if (capacities.length > 1) recommendation.reason = recommendation.action === 'ok'
    ? 'CPU/RAM allowance available in responding regions; request-specific gates still apply' : `${worst.region}: ${recommendation.reason}`;
  // Older peers may omit counts during a rolling deployment. Do not present a
  // partial fleet's provisioning count as an exact total.
  const stats = capacities.every(r => r.data.stats !== undefined) ? {} as Record<string, number> : undefined;
  if (stats) for (const { data } of capacities) for (const [state, n] of Object.entries(data.stats!)) {
    stats[state] = (stats[state] ?? 0) + n;
  }
  return {
    ...local, stats, cluster, hosts, recommendation,
    hourly_created: [...hourly].sort(([a], [b]) => a.localeCompare(b)).map(([hour, n]) => ({ hour, n })),
    unavailableRegions: replies.filter(r => !r.ok).map(r => ({ region: r.region, error: r.error ?? 'unknown' })),
  };
}
