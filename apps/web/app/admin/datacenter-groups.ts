type Host = {
  id: string;
  publicRegion?: string | null;
  region?: string | null;
  zone?: string | null;
  state: string;
  cpuTotal: number;
  cpuAllocated: number;
  ramTotalMb: number;
  ramAllocatedMb: number;
};

/** `region` on a host is the internal datacenter, not the public region.
 * Keep zones together within that datacenter; preserve the caller's host sort.
 */
export function groupHostsByDatacenter<T extends Host>(hosts: T[]) {
  const groups = new Map<string, {
    key: string; region: string; datacenter: string; hosts: T[];
    ready: number; cpuTotal: number; cpuAllocated: number; ramTotalMb: number; ramAllocatedMb: number;
  }>();
  for (const host of hosts) {
    const region = host.publicRegion || host.region || 'unassigned';
    const datacenter = host.region || 'unassigned';
    const key = JSON.stringify([region, datacenter]);
    let group = groups.get(key);
    if (!group) {
      group = { key, region, datacenter, hosts: [], ready: 0, cpuTotal: 0, cpuAllocated: 0, ramTotalMb: 0, ramAllocatedMb: 0 };
      groups.set(key, group);
    }
    group.hosts.push(host);
    if (host.state === 'ready') group.ready++;
    for (const field of ['cpuTotal', 'cpuAllocated', 'ramTotalMb', 'ramAllocatedMb'] as const) {
      group[field] += host[field] ?? 0;
    }
  }
  return [...groups.values()].sort((a, b) => a.region.localeCompare(b.region) || a.datacenter.localeCompare(b.datacenter));
}
