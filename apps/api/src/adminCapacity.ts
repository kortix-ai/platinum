type Host = {
  cpu_total: number; cpu_allocated: number;
  ram_total_mb: number; ram_allocated_mb: number;
  placement_healthy: boolean;
};

/** CPU/RAM allowance only. Template, disk, runtime and request-specific gates
 * still apply; neither aggregate free RAM nor these slots guarantee placement. */
export function allocationHeadroom(hosts: Host[], ramRatio: number, cpuRatio: number, ramMb: number, cpu: number) {
  const inventory = hosts.map(h => {
    const ram_limit_mb = h.ram_total_mb * ramRatio;
    const cpu_limit = h.cpu_total * cpuRatio;
    const slots = (ram: number, cores: number) => ramMb > 0 && cpu > 0
      ? Math.max(0, Math.min(Math.floor(ram / ramMb), Math.floor(cores / cpu))) : 0;
    return {
      ...h, ram_limit_mb,
      ram_headroom_mb: Math.max(0, ram_limit_mb - h.ram_allocated_mb),
      headroom_std: h.placement_healthy
        ? slots(ram_limit_mb - h.ram_allocated_mb, cpu_limit - h.cpu_allocated) : 0,
      total_slots: h.placement_healthy ? slots(ram_limit_mb, cpu_limit) : 0,
    };
  });
  const headroom = inventory.reduce((sum, h) => sum + h.headroom_std, 0);
  const total = inventory.reduce((sum, h) => sum + h.total_slots, 0);
  // Historical rejections deliberately do not enter this decision. They remain
  // visible separately, with the reasons captured when the requests failed.
  const recommendation = !inventory.some(h => h.placement_healthy)
    ? { action: 'consider', reason: 'no hosts currently pass placement health checks; inspect host health' }
    : headroom === 0
      ? { action: 'buy_now', reason: 'no eligible host has CPU/RAM allowance for the standard shape; inspect reservations before adding capacity' }
      : headroom / total <= 0.1
        ? { action: 'consider', reason: '10% or less of standard CPU/RAM allocation slots remain on eligible hosts' }
        : { action: 'ok', reason: 'CPU/RAM allocation headroom available; request-specific placement gates still apply' };
  return { hosts: inventory.map(({ total_slots, ...h }) => h), headroom, recommendation };
}

/** Input is newest-first, over-fetched by one. A bounded list is not a total. */
export function rejectionSummary(rows: { created_at: string | Date }[], now = Date.now(), limit = 50) {
  const recent = rows.filter(r => now - new Date(r.created_at).getTime() < 5 * 60_000);
  return {
    last_hour: Math.min(rows.length, limit), last_hour_exact: rows.length <= limit,
    last_5_min: Math.min(recent.length, limit), last_5_min_exact: recent.length <= limit,
  };
}
