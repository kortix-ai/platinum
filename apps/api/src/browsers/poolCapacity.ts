// The warm pool's room in its region (warmPool.ts keeper; service.ts evictPooledFor).
//
// A pooled browser holds a running browser sandbox (2 vCPU, 2 GiB) that counts against no org's resource
// pool until a create claims it, and in a one-host region no fleet-share ceiling bounds an org either
// (orgPool.ts shareCeiling: the largest host is the whole supply). Prod us-east, 2026-12-07: one host of
// 160 vCPU (240 allocatable at 1.5x, 28 in use) that paying customers run on, and one org granted the
// region with a pool of 4 buckets of 32, 256 vCPU, more than the host had free. So the pool is held to its
// region: its pooled browsers take at most browsers.warm_pool_max_region_share of the region's allocatable
// vCPU, and never leave it less than browsers.warm_pool_min_free_vcpu free for creates. A create that
// still finds no room evicts pooled browsers to make it (service.ts evictPooledFor).

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { K, cfgNumber } from '../config';
import { cpuAllocRatio } from '../scheduler';
import { regionScope } from '../regionSql';

/** This region's general-pool hosts that take placements now: their allocatable vCPU (cpu_total at the
 *  allocation ratio) and how much of it no sandbox holds. Hosts without a GPU only: a fill never takes a
 *  GPU host (scheduler.ts excludeGpuHosts), so a GPU host's room is none a fill can use. */
export type RegionRoom = { allocatable: number; free: number };

export async function regionRoom(): Promise<RegionRoom> {
  const ratio = cpuAllocRatio();
  const [r] = await db.execute(sql`
    SELECT COALESCE(SUM(FLOOR(cpu_total * ${ratio}::float8)), 0)::int AS allocatable,
           COALESCE(SUM(GREATEST(FLOOR(cpu_total * ${ratio}::float8) - cpu_allocated, 0)), 0)::int AS free
      FROM hosts
     WHERE state = 'ready' AND COALESCE(pool, 'general') = 'general' AND gpu_total = 0
       AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND last_heartbeat > now() - interval '2 minutes'
       AND ${regionScope(sql`region`)}`) as unknown as Array<{ allocatable: number; free: number }>;
  return { allocatable: Number(r?.allocatable ?? 0), free: Number(r?.free ?? 0) };
}

/** browsers.warm_pool_max_region_share: the most of the region's allocatable vCPU pooled browsers hold. */
export const maxRegionShare = (): number => {
  try { const v = cfgNumber(K.BROWSERS_WARM_POOL_MAX_REGION_SHARE); return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.25; } catch { return 0.25; }
};
/** browsers.warm_pool_min_free_vcpu: the vCPU no fill may take from the region's free room. */
export const minFreeVcpu = (): number => {
  try { return Math.max(0, Math.floor(cfgNumber(K.BROWSERS_WARM_POOL_MIN_FREE_VCPU))); } catch { return 32; }
};

/**
 * The vCPU the keeper may still fill now, and which limit sets it: the region's share less what pooled
 * browsers hold (`pooledCpu`, ready or filling), and the free room less the floor and less the fills
 * whose sandbox is not placed yet (`unplacedCpu`: not yet in any host's allocation). Never below 0.
 * No host taking placements (none ready, or none heartbeating): no bound, since no fill can be placed
 * then and there is no one's room to keep; the fills fail on their own and back off.
 */
export function fillBudget(room: RegionRoom, pooledCpu: number, unplacedCpu: number, share: number, minFree: number): { cpu: number; by: 'share' | 'free' } {
  if (room.allocatable <= 0) return { cpu: Number.POSITIVE_INFINITY, by: 'share' };
  const byShare = Math.floor(room.allocatable * share) - pooledCpu;
  const byFree = room.free - unplacedCpu - minFree;
  return { cpu: Math.max(0, Math.min(byShare, byFree)), by: byShare <= byFree ? 'share' : 'free' };
}
