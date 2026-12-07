// Browsers prefer hosts (browsers.prefer_hosts; one org: limits.org_overrides[org].browserPreferHosts).
//
// WHY. A region can hold hosts that run browsers much faster than the rest: Prod us-east 2026-12-07 gained
// a Ryzen 9 9950X3D beside its EPYC 7452, which ran the 10-action Chromium loop at 18-20 actions/s on 2
// cores against 7.2. Browsers should land there first, and the regular hosts must stay the automatic
// fallback: a host that is full, cordoned, draining, unhealthy or being rolled must never fail a create.
//
// THE MODEL. A preference, never a fence (a fence is a host pool, hostPools.ts, which a browser never
// names). The preferred hosts become the create's preferHostIds: scheduler.ts ranks them first among the
// hosts it would place on anyway (after warm-snapshot and rootfs locality, before queue depth and the
// free-room lottery) and filters nothing. Eligibility (state ready, a fresh heartbeat, room at the
// allocation ratios, hostHealthGate's refuse lines, cordon, pool) is the same WHERE as without it, so a
// create that succeeds without the setting succeeds with it, and a preferred host that cannot take the
// create simply is not a candidate. The warm pool's region room (poolCapacity.ts) is region-wide and
// unchanged.
//
// THE WARM FALLBACK. Fills are browser creates too, so they go to the preferred hosts first, and claims
// take a pooled browser on a preferred host first (warmPool.ts claimPooled). Each bucket still keeps
// browsers.warm_pool_fallback_floor pooled browsers on the OTHER hosts (wantsFloorFill): such a fill ranks
// the other general hosts of the region first instead, so a create that falls back is still served warm.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { K, cfgNumber, browserPreferHostsFor } from '../config';
import { pgTextArray } from '../scheduler';
import { resolveRegionToDatacenters } from '../regions';
import { regionScope } from '../regionSql';

const textArray = (xs: readonly string[]) => sql`${pgTextArray(xs)}::text[]`;

/** A list's host ids and zones (`zone:<zone>`). */
export function splitPreferEntries(list: readonly string[]): { ids: string[]; zones: string[] } {
  const ids: string[] = [], zones: string[] = [];
  for (const e of list) (e.startsWith('zone:') ? zones : ids).push(e.startsWith('zone:') ? e.slice(5) : e);
  return { ids, zones };
}

// A zone's hosts change only when a host joins or leaves: read at most every 15 s per list.
const ZONE_TTL_MS = 15_000;
const zoneMemo = new Map<string, { at: number; ids: string[] }>();
export function __resetPreferHostsForTests(): void { zoneMemo.clear(); }

/** The host ids this org's browsers prefer: the listed ids, and every host registered in a listed zone.
 *  [] when the org has no preference (the default). */
export async function preferredHostIds(orgId: string | null | undefined, now = Date.now()): Promise<string[]> {
  const list = browserPreferHostsFor(orgId);
  if (!list.length) return [];
  const { ids, zones } = splitPreferEntries(list);
  if (!zones.length) return [...new Set(ids)];
  const key = JSON.stringify(list);
  const hit = zoneMemo.get(key);
  if (hit && now - hit.at < ZONE_TTL_MS) return hit.ids;
  const rows = await db.execute(sql`SELECT id FROM hosts WHERE zone = ANY(${textArray(zones)}) AND state <> 'gone'`) as unknown as Array<{ id: string }>;
  const out = [...new Set([...ids, ...rows.map((r) => r.id)])];
  zoneMemo.set(key, { at: now, ids: out });
  return out;
}

/**
 * The hosts a browser create (or warm-pool fill) of this org ranks first, as scheduler preferHostIds, or
 * null for no preference. `floor`: a fill keeping the bucket's floor on the other hosts
 * (wantsFloorFill), which ranks the region's other general hosts first instead; null when there are none
 * (it then ranks nothing, and places as any create).
 */
export async function browserPreferHostIds(orgId: string, opts: { floor: boolean; region: string | null }): Promise<string[] | null> {
  const preferred = await preferredHostIds(orgId);
  if (!preferred.length) return null;
  if (!opts.floor) return preferred;
  const dcs = opts.region ? resolveRegionToDatacenters(opts.region) : null;
  const rows = await db.execute(sql`
    SELECT id FROM hosts
     WHERE state = 'ready' AND COALESCE(pool, 'general') = 'general' AND id <> ALL(${textArray(preferred)})
       AND ${dcs?.length ? sql`region = ANY(${textArray(dcs)})` : regionScope(sql`region`)}`) as unknown as Array<{ id: string }>;
  return rows.length ? rows.map((r) => r.id) : null;
}

/** browsers.warm_pool_fallback_floor: pooled browsers per bucket kept off the preferred hosts. */
export const fallbackFloor = (): number => {
  try { const v = cfgNumber(K.BROWSERS_WARM_POOL_FALLBACK_FLOOR); return Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 1; } catch { return 1; }
};

/**
 * Whether the fill making pooled browser `browserId` should keep its bucket's floor on the other hosts:
 * the org prefers hosts, the floor is above 0, and fewer than the floor of the bucket's live pooled
 * browsers (ready or filling, this one aside) sit on a host outside the preferred ones. A fill whose
 * sandbox is not placed yet counts nowhere; two such fills at once may both keep the floor, which only
 * leaves one more browser on a regular host.
 */
export async function wantsFloorFill(orgId: string, browserId: string): Promise<boolean> {
  const floor = fallbackFloor();
  if (floor <= 0) return false;
  const preferred = await preferredHostIds(orgId);
  if (!preferred.length) return false;
  const [r] = await db.execute(sql`
    SELECT count(*)::int AS n
      FROM browsers p JOIN sandboxes s ON s.id = p.sandbox_id
     WHERE p.org_id = ${orgId} AND p.id <> ${browserId}
       AND p.pool_key = (SELECT pool_key FROM browsers WHERE id = ${browserId} AND org_id = ${orgId})
       AND p.deleted_at IS NULL AND p.failed_at IS NULL AND s.deleted_at IS NULL
       AND s.host_id IS NOT NULL AND s.host_id <> ALL(${textArray(preferred)})`) as unknown as Array<{ n: number }>;
  return Number(r?.n ?? 0) < floor;
}
