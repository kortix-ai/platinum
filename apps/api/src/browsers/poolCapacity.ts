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
import { resolveRegionToDatacenters } from '../regions';
import { GENERAL_POOL } from '../hostPools';

/** This region's general-pool hosts that take placements now: their allocatable vCPU (cpu_total at the
 *  allocation ratio) and how much of it no sandbox holds. Hosts without a GPU only: a fill never takes a
 *  GPU host (scheduler.ts excludeGpuHosts), so a GPU host's room is none a fill can use.
 *  `fleet`: the region's hosts, only when one of them has a GPU (fillPlaceable). */
export type RegionRoom = { allocatable: number; free: number; fleet?: FleetHost[] };
/** `takesFill`: no GPU, and taking placements now. */
export type FleetHost = { id: string; region: string; pool: string; gpu: boolean; takesFill: boolean };

/** `pools`: the dedicated pools the fills may go to (an org's default pool). Their hosts are the room when the
 *  region has GPU hosts and no general host without one, so those fills are bounded too. */
export async function regionRoom(pools: readonly string[] = []): Promise<RegionRoom> {
  const ratio = cpuAllocRatio();
  const takesFill = sql`state = 'ready' AND gpu_total = 0 AND COALESCE(metadata->>'cordoned', '') <> 'true'
       AND last_heartbeat > now() - interval '2 minutes'`;
  const [r] = await db.execute(sql`
    SELECT COALESCE(SUM(FLOOR(cpu_total * ${ratio}::float8)), 0)::int AS allocatable,
           COALESCE(SUM(GREATEST(FLOOR(cpu_total * ${ratio}::float8) - cpu_allocated, 0)), 0)::int AS free,
           EXISTS (SELECT 1 FROM hosts WHERE gpu_total > 0 AND state <> 'gone' AND ${regionScope(sql`region`)}) AS has_gpu
      FROM hosts
     WHERE COALESCE(pool, ${GENERAL_POOL}) = ${GENERAL_POOL} AND ${takesFill}
       AND ${regionScope(sql`region`)}`) as unknown as Array<{ allocatable: number; free: number; has_gpu: boolean }>;
  const room: RegionRoom = { allocatable: Number(r?.allocatable ?? 0), free: Number(r?.free ?? 0) };
  if (!r?.has_gpu) return room;
  const rows = await db.execute(sql`
    SELECT id, region, COALESCE(pool, ${GENERAL_POOL}) AS pool, gpu_total > 0 AS gpu, (${takesFill}) AS takes_fill,
           FLOOR(cpu_total * ${ratio}::float8)::int AS allocatable,
           GREATEST(FLOOR(cpu_total * ${ratio}::float8) - cpu_allocated, 0)::int AS free
      FROM hosts WHERE state <> 'gone' AND ${regionScope(sql`region`)}`) as unknown as Array<{ id: string; region: string; pool: string; gpu: boolean; takes_fill: boolean; allocatable: number; free: number }>;
  room.fleet = rows.map((h) => ({ id: h.id, region: h.region, pool: h.pool, gpu: h.gpu, takesFill: h.takes_fill }));
  if (room.allocatable <= 0) {
    for (const h of rows) if (h.takes_fill && pools.includes(h.pool)) { room.allocatable += h.allocatable; room.free += h.free; }
  }
  return room;
}

/**
 * Whether a fill has a host it may be placed on: false when the hosts it can reach (its pinned host, else
 * those of its pool tiers and region) include a GPU host and none without one takes placements. Such a fill
 * is refused every time (scheduler.ts excludeGpuHosts), and each refusal is an audit row that pages as a
 * customer's, so it is not started. With no GPU host in reach, true: a host that is down comes back, and
 * the fill backs off until then.
 *
 * Not started, rather than let onto a GPU host in a fleet with no other: idle inventory there holds RAM and
 * vCPUs a GPU create needs, and nothing gives them back (evictPooledFor runs for no GPU create, and never
 * retires a pooled sandbox).
 */
export function fillPlaceable(room: RegionRoom, fill: { pools: readonly string[]; region: string | null; hostId: string | null }): boolean {
  if (!room.fleet) return true;
  const dcs = resolveRegionToDatacenters(fill.region);
  const reach = room.fleet.filter((h) => fill.hostId ? h.id === fill.hostId : fill.pools.includes(h.pool) && (!dcs || dcs.includes(h.region)));
  return !reach.some((h) => h.gpu) || reach.some((h) => h.takesFill);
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
 * then and there is no one's room to keep; the fills fail on their own and back off. Unless the region has
 * a GPU host: then there is no room for a fill (fillPlaceable), so 0.
 */
export function fillBudget(room: RegionRoom, pooledCpu: number, unplacedCpu: number, share: number, minFree: number): { cpu: number; by: 'share' | 'free' | 'gpu' } {
  if (room.allocatable <= 0 && room.fleet) return { cpu: 0, by: 'gpu' };
  if (room.allocatable <= 0) return { cpu: Number.POSITIVE_INFINITY, by: 'share' };
  const byShare = Math.floor(room.allocatable * share) - pooledCpu;
  const byFree = room.free - unplacedCpu - minFree;
  return { cpu: Math.max(0, Math.min(byShare, byFree)), by: byShare <= byFree ? 'share' : 'free' };
}
