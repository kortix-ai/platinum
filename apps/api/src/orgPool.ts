// THE ORG POOL: the one place that decides how much compute an org may hold
// allocated in this region, and the one check every allocating path calls.
//
// An org's EFFECTIVE pool, per resource, is
//
//   min( its configured pool            (config.ts orgPoolLimits: always finite),
//        its share of the region        (limits.org_max_fleet_share_pct of the
//                                        region's placeable supply, never less
//                                        than one host) )
//
// WHY BOTH. A finite configured pool is not enough: on 2026-11-02 one org's pool
// was sized in isolation, and its CI fleet filled the shared eu-west hosts until
// every 12 GB create of another org was refused for four hours. The share bound
// ties every pool to the hardware that exists: whatever an org's tier says, it
// caps out at its share of the region and the rest of the region keeps working.
// It applies to EVERY org and every role, internal orgs and platform admins
// included — an operator's own org can take the fleet down as easily as anyone.
//
// GPUs have only the configured limit (maxTotalGpus); the share does not apply to them.
// Like the other three it is counted per region.
//
// The supply is this region's (sandboxes, hosts and the pool count are regional,
// db/ownership.ts), read from the hosts table and cached for 30 s.

import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { cfgNumber, K, orgPoolLimits, type PoolLimits } from './config';
import { cpuAllocRatio, ramAllocRatioFor } from './scheduler';

export type Supply = { cpu: number; ramMb: number; diskGb: number; maxHost: { cpu: number; ramMb: number; diskGb: number }; hosts: number };
export type PoolResource = 'cpu' | 'ram_mb' | 'disk_gb';
export type PoolRefusal = { resource: PoolResource; used: number; adding: number; cap: number; configured: number; share_ceiling: number | null };
type Exec = { execute: (q: any) => Promise<any> };

const SUPPLY_TTL_MS = 30_000;
let supplyCache: { at: number; value: Supply | null } | null = null;

/** A background read of the supply (regionSupply `ahead`) in flight. */
let supplyAhead: Promise<unknown> | null = null;

/** Placeable supply of this region: ready, uncordoned, heartbeating hosts × the allocation ratios.
 *  `ahead` (a fast warm-pool claim, browsers/warmPool.ts; a create, api/sandboxes.ts createSupply): an entry at least half its TTL old is
 *  answered as it is and read again in the background, so steady callers never wait for the read; no
 *  entry is ever served past the TTL. */
export async function regionSupply(ex: Exec = db, now = Date.now(), ahead = false): Promise<Supply | null> {
  if (supplyCache && now - supplyCache.at < SUPPLY_TTL_MS) {
    if (ahead && !supplyAhead && now - supplyCache.at >= SUPPLY_TTL_MS / 2) {
      const sent = Date.now();
      // A background read that failed keeps the entry it was refreshing: storing its null
      // would drop the share ceiling for a whole TTL on one dropped connection. The entry
      // still expires at its own TTL, and the next foreground read answers then.
      supplyAhead = readSupply(ex).then((value) => { if (value) supplyCache = { at: sent, value }; }).finally(() => { supplyAhead = null; });
    }
    return supplyCache.value;
  }
  const value = await readSupply(ex);
  supplyCache = { at: now, value };
  return value;
}

/** One read of the region's supply; null when it fails (logged). */
async function readSupply(ex: Exec): Promise<Supply | null> {
  let value: Supply | null = null;
  try {
    const rows = await ex.execute(sql`
      SELECT COALESCE(pool, 'general') AS pool, cpu_total, ram_total_mb, disk_total_gb, gpu_total FROM hosts
       WHERE state = 'ready' AND COALESCE(metadata->>'cordoned', '') <> 'true'
         AND last_heartbeat > now() - interval '2 minutes'`) as any;
    const list: any[] = Array.isArray(rows) ? rows : (rows?.rows ?? []);
    const cpuRatio = cpuAllocRatio();
    value = { cpu: 0, ramMb: 0, diskGb: 0, maxHost: { cpu: 0, ramMb: 0, diskGb: 0 }, hosts: list.length };
    for (const h of list) {
      const cpu = Math.floor(Number(h.cpu_total) * cpuRatio);
      // At most 1 on a GPU host (scheduler.ts, NO RAM OVERCOMMIT ON A GPU HOST): its supply is what placement sells.
      const ramMb = Math.floor(Number(h.ram_total_mb) * ramAllocRatioFor(h.pool, Number(h.gpu_total ?? 0)));
      const diskGb = Number(h.disk_total_gb);
      value.cpu += cpu; value.ramMb += ramMb; value.diskGb += diskGb;
      value.maxHost = { cpu: Math.max(value.maxHost.cpu, cpu), ramMb: Math.max(value.maxHost.ramMb, ramMb), diskGb: Math.max(value.maxHost.diskGb, diskGb) };
    }
  } catch (e: any) {
    // No supply known: the configured (finite) pool still applies.
    console.warn(`[org-pool] region supply unavailable, share ceiling not applied: ${e?.message ?? e}`);
    value = null;
  }
  return value;
}

/** Test seam: forget the cached supply. */
export function resetRegionSupplyCache(): void { supplyCache = null; }

/**
 * The share ceiling for one resource: pct × supply, never below one host. null
 * without a supply, and null when it would be the whole region (a one-host
 * region): a ceiling equal to everything protects no one, and the host's own
 * capacity check answers that case with its 503.
 */
export function shareCeiling(supply: Supply | null, field: 'cpu' | 'ramMb' | 'diskGb', pct = cfgNumber(K.ORG_MAX_FLEET_SHARE_PCT)): number | null {
  if (!supply || supply.hosts === 0) return null;
  const p = Math.min(100, Math.max(1, Number(pct) || 40));
  const c = Math.max(Math.floor((supply[field] * p) / 100), supply.maxHost[field]);
  return c >= supply[field] ? null : c;
}

/** An org's effective pool here: min(configured, share ceiling). Always finite and positive. */
export function effectiveOrgPool(orgId: string, supply: Supply | null): PoolLimits & { configured: PoolLimits; ceiling: { cpu: number | null; ramMb: number | null; diskGb: number | null } } {
  const configured = orgPoolLimits(orgId);
  const ceiling = { cpu: shareCeiling(supply, 'cpu'), ramMb: shareCeiling(supply, 'ramMb'), diskGb: shareCeiling(supply, 'diskGb') };
  const min = (a: number, b: number | null) => (b === null ? a : Math.max(1, Math.min(a, b)));
  return {
    maxTotalCpu: min(configured.maxTotalCpu, ceiling.cpu),
    maxTotalRamMb: min(configured.maxTotalRamMb, ceiling.ramMb),
    maxTotalDiskGb: min(configured.maxTotalDiskGb, ceiling.diskGb),
    maxTotalGpus: configured.maxTotalGpus, // no share ceiling: a region has few, a share would undercut the plan
    configured, ceiling,
  };
}

/**
 * Would allocating `add` more push the org past its effective pool? Counts every
 * sandbox of the org that holds allocation (all live states except failed-start,
 * archived, archiving, stopped, deleted), minus `excludeId`. null = room.
 * Every role is checked: there is no exemption.
 */
export async function orgPoolViolation(
  ex: Exec, orgId: string, addCpu: number, addRamMb: number, addDiskGb: number, excludeId?: string,
): Promise<PoolRefusal | null> {
  const pool = effectiveOrgPool(orgId, await regionSupply());
  return poolViolationForUsage(pool, await orgPoolUsage(ex, orgId, excludeId), addCpu, addRamMb, addDiskGb);
}

/** What the org holds allocated here now: the sum orgPoolViolation checks, minus `excludeId`. */
export async function orgPoolUsage(ex: Exec, orgId: string, excludeId?: string): Promise<{ cpu: number; ramMb: number; diskGb: number }> {
  return orgPoolUsageOf(await ex.execute(orgPoolUsageStatement(orgId, excludeId)));
}

/** orgPoolUsage's statement, for a caller that sends it in a pipelined batch. */
export function orgPoolUsageStatement(orgId: string, excludeId?: string) {
  return sql`
    SELECT COALESCE(SUM(cpu), 0)::int AS cpu,
           -- The guests' RAM: a burst RAM sandbox's burst_ram_mb above its ram_mb, from the partial index of such
           -- rows (sandbox_spawn_check_pool, migration 0262, reads the same), so the main sum stays as it was.
           (COALESCE(SUM(ram_mb), 0) + (SELECT COALESCE(SUM(GREATEST(b.burst_ram_mb - b.ram_mb, 0)), 0) FROM sandboxes b
              WHERE b.org_id = ${orgId} AND b.burst_ram_mb IS NOT NULL AND b.deleted_at IS NULL
                AND b.state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
                AND (b.metadata->>'pool') IS DISTINCT FROM 'true'
                AND b.id <> COALESCE(${excludeId ?? null}, '__none__')))::bigint AS ram_mb,
           COALESCE(SUM(disk_gb), 0)::int AS disk_gb
      FROM sandboxes
     WHERE org_id = ${orgId}
       AND deleted_at IS NULL
       AND state NOT IN ('failed-start', 'archived', 'archiving', 'stopped', 'deleted')
       -- A warm-pool browser (browsers/warmPool.ts) is platform inventory until a create claims it
       -- (sandbox_spawn_check_pool, migration 0239, reads the same).
       AND (metadata->>'pool') IS DISTINCT FROM 'true'
       AND id <> COALESCE(${excludeId ?? null}, '__none__')`;
}

/** orgPoolUsage's answer from its statement's rows. */
export function orgPoolUsageOf(rows: any): { cpu: number; ramMb: number; diskGb: number } {
  const u = (Array.isArray(rows) ? rows : rows?.rows ?? [])[0] ?? { cpu: 0, ram_mb: 0, disk_gb: 0 };
  return { cpu: Number(u.cpu), ramMb: Number(u.ram_mb), diskGb: Number(u.disk_gb) };
}

/** Evaluate an authoritative post-commit usage snapshot with the SAME policy. */
export function poolViolationForUsage(pool: ReturnType<typeof effectiveOrgPool>, used: { cpu: number; ramMb: number; diskGb: number }, addCpu: number, addRamMb: number, addDiskGb: number): PoolRefusal | null {
  const check = (resource: PoolResource, usedV: number, add: number, cap: number, configured: number, ceiling: number | null): PoolRefusal | null =>
    usedV + add > cap ? { resource, used: usedV, adding: add, cap, configured, share_ceiling: ceiling } : null;
  return check('cpu', used.cpu, addCpu, pool.maxTotalCpu, pool.configured.maxTotalCpu, pool.ceiling.cpu)
    ?? check('ram_mb', used.ramMb, addRamMb, pool.maxTotalRamMb, pool.configured.maxTotalRamMb, pool.ceiling.ramMb)
    ?? check('disk_gb', used.diskGb, addDiskGb, pool.maxTotalDiskGb, pool.configured.maxTotalDiskGb, pool.ceiling.diskGb);
}

/** The 429 body every allocating path answers when the org pool is full. */
export function poolExceededBody(r: PoolRefusal) {
  const unit = r.resource === 'cpu' ? 'vCPU' : r.resource === 'disk_gb' ? 'GB disk' : 'MB RAM';
  const why = r.share_ceiling !== null && r.cap === r.share_ceiling && r.cap < r.configured
    ? ` (capped at ${r.cap} ${unit}: this org's share of the region, limits.org_max_fleet_share_pct)`
    : '';
  return {
    error: `org resource pool exhausted — ${r.used}/${r.cap} ${unit} in use, this needs ${r.adding} more${why}. Stop some sandboxes or ask the operator to raise your tier.`,
    code: 'pool_exceeded', resource: r.resource, used: r.used, adding: r.adding, cap: r.cap,
  };
}
