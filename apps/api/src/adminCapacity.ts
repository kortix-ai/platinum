type Host = {
  cpu_total: number; cpu_allocated: number;
  ram_total_mb: number; ram_allocated_mb: number;
  placement_healthy: boolean;
  pool?: string | null;
};

/** CPU/RAM allowance only. Template, disk, runtime and request-specific gates
 * still apply; neither aggregate free RAM nor these slots guarantee placement. */
// Warm spares (P4, docs/internal/volume-node-share-plan.md): a new bare-metal
// node takes 3-45 min to join, so the fleet keeps `warmSpares` healthy hosts
// with nothing allocated, ready for a fan-out that outgrows its replica host or
// a burst. Advisory: it only changes the recommendation, and 0 (the default,
// placement.warm_spare_hosts) leaves it exactly as before. Nothing here buys or
// provisions a server.
// `ramRatio` is one number for the whole fleet, or per host (a dedicated pool can
// carry its own, overcommit.ram_alloc_ratio_by_pool → scheduler.ramAllocRatioFor).
// `cpuRatio` likewise (overcommit.cpu_alloc_ratio_by_pool → scheduler.cpuAllocRatioFor).
export function allocationHeadroom<H extends Host>(hosts: H[], ramRatio: number | ((h: H) => number), cpuRatio: number | ((h: H) => number), ramMb: number, cpu: number, warmSpares = 0) {
  const inventory = hosts.map(h => {
    const ram_limit_mb = h.ram_total_mb * (typeof ramRatio === 'function' ? ramRatio(h) : ramRatio);
    const cpu_limit = h.cpu_total * (typeof cpuRatio === 'function' ? cpuRatio(h) : cpuRatio);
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
  const spares = inventory.filter(h => h.placement_healthy && h.cpu_allocated <= 0 && h.ram_allocated_mb <= 0).length;
  const base = !inventory.some(h => h.placement_healthy)
    ? { action: 'consider', reason: 'no hosts currently pass placement health checks; inspect host health' }
    : headroom === 0
      ? { action: 'buy_now', reason: 'no eligible host has CPU/RAM allowance for the standard shape; inspect reservations before adding capacity' }
      : headroom / total <= 0.1
        ? { action: 'consider', reason: '10% or less of standard CPU/RAM allocation slots remain on eligible hosts' }
        : { action: 'ok', reason: 'CPU/RAM allocation headroom available; request-specific placement gates still apply' };
  const recommendation = base.action === 'ok' && warmSpares > 0 && spares < warmSpares
    ? { action: 'consider', reason: `${spares} of ${warmSpares} warm spare hosts (healthy, nothing allocated; placement.warm_spare_hosts): a burst or a spill off a full replica host waits 3-45 min for a new node` }
    : base;
  return { hosts: inventory.map(({ total_slots, ...h }) => h), headroom, recommendation, warm_spares: { want: warmSpares, have: spares } };
}

/** Input is newest-first, over-fetched by one. A bounded list is not a total.
 *
 * `last_5_min_opted_out` counts the refusals whose caller pinned a dedicated
 * pool with pool_fallback 'none': that pool was full and the caller declined
 * the general fleet. It is not a fleet shortage. VULCAN (Kortix's CI runners)
 * does this on purpose, asking `fast` for 4 vCPU first and retrying 2 vCPU on
 * general ~0.3 s later, which put hundreds of these a day under the same
 * amber banner as a real outage. */
export function rejectionSummary(
  rows: { created_at: string | Date; pool_fallback?: string | null }[], now = Date.now(), limit = 50,
) {
  const recent = rows.filter(r => now - new Date(r.created_at).getTime() < 5 * 60_000);
  return {
    last_hour: Math.min(rows.length, limit), last_hour_exact: rows.length <= limit,
    last_5_min: Math.min(recent.length, limit), last_5_min_exact: recent.length <= limit,
    last_5_min_opted_out: recent.slice(0, limit).filter(r => r.pool_fallback === 'none').length,
  };
}
