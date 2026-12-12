// Runners: whether a runner VM's recent samples look like a miner. Pure: the
// guard (runners/abuse.ts) feeds it and acts on its verdict.
//
// A miner, from outside the VM: every vCPU pinned near 100%, flat, for as
// long as the job runs, while nothing else happens. It computes hashes and
// writes nothing, so the disk does not grow and memory does not move.
//
// A build: CPU high but uneven (configure, then compile on every core, then a
// single-threaded link, then tests), with the disk growing (objects, caches,
// artifacts) and memory moving. A long C++ build can hold every core at 100%
// for twenty minutes, so CPU alone is not enough when disk and memory are
// known; when they are not, CPU alone must hold for twice as long.

export type Point = {
  t: number;
  /** All vCPUs together, 0-100. */
  cpu: number;
  /** Memory in use, MiB, when known. */
  memMb?: number | null;
  /** Disk in use, MiB, when known. */
  diskMb?: number | null;
};

export type Verdict =
  | { mining: false; why: string }
  | { mining: true; why: string; stats: { samples: number; spanMs: number; mean: number; min: number; diskGrowthMb: number | null; memRangePct: number | null } };

/** How long the pattern must hold (with disk or memory known; twice this without). */
export const CPU_WINDOW_MS = 20 * 60_000;
/** A sample at or above this counts as pinned. */
export const CPU_THRESHOLD = 95;
/** Below this the disk is "not growing": a miner's log file, apt's lists. */
export const DISK_GROWTH_MB = 256;
/** Memory moving more than this share of its mean is a workload, not a hash loop. */
export const MEM_RANGE_PCT = 15;
// Of the window's samples at least this share pinned, and none lower than the
// threshold minus the allowance (a build's link or test phase dips far lower).
const PINNED_SHARE = 0.95;
const DIP_ALLOWANCE = 15;
const MIN_SAMPLES = 5;

/** Whether `points` (oldest first) show sustained, flat, all-core CPU with no build-like activity. */
export function evaluateCpu(points: readonly Point[], windowMs = CPU_WINDOW_MS, threshold = CPU_THRESHOLD): Verdict {
  if (points.length < MIN_SAMPLES) return { mining: false, why: 'too few samples' };
  const last = points[points.length - 1]!.t;
  const hasSide = points.some((p) => p.diskMb != null || p.memMb != null);
  const span = hasSide ? windowMs : windowMs * 2;
  const win = points.filter((p) => p.t >= last - span);
  const spanMs = last - win[0]!.t;
  // The history must reach back the whole window.
  const covered = points[0]!.t <= last - span + 60_000 && spanMs >= span - 60_000;
  if (!covered || win.length < MIN_SAMPLES) return { mining: false, why: 'not sustained long enough' };
  const cpus = win.map((p) => p.cpu);
  const mean = cpus.reduce((a, b) => a + b, 0) / cpus.length;
  const min = Math.min(...cpus);
  const pinned = cpus.filter((c) => c >= threshold).length / cpus.length;
  if (pinned < PINNED_SHARE || min < threshold - DIP_ALLOWANCE) return { mining: false, why: 'cpu not pinned' };

  const disks = win.map((p) => p.diskMb).filter((d): d is number => d != null);
  const diskGrowthMb = disks.length >= 2 ? Math.max(...disks) - disks[0]! : null;
  if (diskGrowthMb != null && diskGrowthMb >= DISK_GROWTH_MB) return { mining: false, why: 'busy but build-like: disk growing' };
  const mems = win.map((p) => p.memMb).filter((m): m is number => m != null);
  const memMean = mems.length ? mems.reduce((a, b) => a + b, 0) / mems.length : 0;
  const memRangePct = mems.length >= 2 && memMean > 0 ? ((Math.max(...mems) - Math.min(...mems)) / memMean) * 100 : null;
  if (memRangePct != null && memRangePct > MEM_RANGE_PCT) return { mining: false, why: 'busy but build-like: memory moving' };

  return {
    mining: true,
    why: `all vCPUs at ${mean.toFixed(1)}% (min ${min.toFixed(1)}%) for ${Math.round(spanMs / 60_000)} min`
      + (diskGrowthMb != null ? `, disk +${Math.round(diskGrowthMb)} MiB` : '')
      + (memRangePct != null ? `, memory within ${memRangePct.toFixed(1)}%` : ''),
    stats: { samples: win.length, spanMs, mean, min, diskGrowthMb, memRangePct },
  };
}

/** Drop points older than anything evaluateCpu could look at. */
export const prune = (points: Point[], windowMs = CPU_WINDOW_MS): Point[] => {
  const last = points[points.length - 1]?.t ?? 0;
  return points.filter((p) => p.t >= last - windowMs * 2 - 60_000);
};
