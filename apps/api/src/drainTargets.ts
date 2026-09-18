// Where a draining host's sandboxes go.
//
// The drain ranked targets by cpu_used_pct alone. A drain for disk_pressure
// moves STOPPED sandboxes — disk, not CPU — and the least-busy host is the
// newest one, which is also the one already filling fastest. node-5 drained
// on 2026-09-16 and node-6 took most of it: 80 % → 86 % in ninety minutes,
// heading for its own disk_pressure cordon at 90 % while node-1 sat at 71 %.
// The drain was moving the pressure, not relieving it.
//
// Rank by free disk first: a host at or above DRAIN_TARGET_DISK_MAX_PCT is not
// a target while any other host is under it (it needs the headroom for its
// own tenants and for the disk-pressure self-heal at 82 %), and among the
// rest the emptiest disk goes first, CPU breaking ties. When every host is
// over the line the fullest-but-still-ready fleet is what we have: keep them
// all, emptiest first, rather than stall the drain.
export const DRAIN_TARGET_DISK_MAX_PCT = 85;

export type DrainTargetHost = { id: string; metadata?: unknown };

export function hostDiskPct(h: DrainTargetHost): number | null {
  const du = (h.metadata as any)?.diskUsage;
  const total = Number(du?.fsTotalBytes ?? 0);
  const avail = Number(du?.fsAvailBytes ?? NaN);
  if (!(total > 0) || !Number.isFinite(avail)) return null;
  return (1 - avail / total) * 100;
}

export function hostCpuPct(h: DrainTargetHost): number {
  return Number((h.metadata as any)?.cpu_used_pct ?? 0);
}

/**
 * Candidates ordered best-first. A host that has never reported disk usage
 * counts as full: it cannot show it has room, so it is passed over while any
 * other host has some, and kept (last) when none does.
 */
export function rankDrainTargets<T extends DrainTargetHost>(
  candidates: readonly T[],
  maxDiskPct = DRAIN_TARGET_DISK_MAX_PCT,
): T[] {
  const disk = (h: T) => hostDiskPct(h) ?? 100;
  const ranked = [...candidates].sort((a, b) => (disk(a) - disk(b)) || (hostCpuPct(a) - hostCpuPct(b)));
  const underLine = ranked.filter((h) => disk(h) < maxDiskPct);
  return underLine.length ? underLine : ranked;
}
