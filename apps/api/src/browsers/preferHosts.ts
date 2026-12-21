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
// browsers.warm_pool_fallback_floor pooled browsers on the OTHER hosts (wantsFloorFill), or the org's own
// limits.org_overrides[org].browserWarmPoolFallbackFloor: such a fill ranks the other general hosts of the
// region first instead, so a create that falls back is still served warm.
//
// A LARGE FLOOR. One preferred host saturates on a burst (Prod us-east 2026-12-09: a 50-browser bucket held
// ~49 of its browsers on the 16-core host; on Dev the same day, 25 browsers at once on one 16-thread host
// ran a task at p50 21.6 s against 3.6 s alone, at 99.9% CPU), so an org may keep a share of each bucket on
// the other hosts: floor 25 of 50 lets a burst's first 25 claims take the preferred host and the next 25 the
// others. The same count holds at any floor: fills go to the other hosts until the floor is met, then to the
// preferred ones; claims take the preferred hosts' first, so a refill after them goes back to the preferred
// hosts, and only claims past those (the floor's own) bring floor fills back. The keeper's region share and
// min-free room (poolCapacity.ts) gate every fill as before, and each fill is still placed only where the
// scheduler has room: the floor ranks hosts, it never adds room.

import { sql } from 'drizzle-orm';
import { db } from '../db/client';
import { browserPreferHostsFor, browserWarmPoolFallbackFloorFor } from '../config';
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
export function __resetPreferHostsForTests(): void { zoneMemo.clear(); floorPending.clear(); floorTurn.clear(); }

/** The host ids this org's browsers prefer: the listed ids, and every host registered in a listed zone.
 *  [] when the org has no preference (the default). */
export async function preferredHostIds(orgId: string | null | undefined, now = Date.now()): Promise<string[]> {
  return preferListHostIds(browserPreferHostsFor(orgId), now);
}

/** A prefer-hosts list's host ids (browsers.prefer_hosts' shape, also sandboxPreferHosts.ts): the listed ids, and
 *  every host registered in a listed zone. [] for an empty list. */
export async function preferListHostIds(list: readonly string[], now = Date.now()): Promise<string[]> {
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

// Floor fills this process decided whose sandbox is not placed yet (browser id -> when). The region leader's keeper
// runs every fill of the region (warmPool.ts), up to browsers.warm_pool_fills at once, and a fill links its sandbox
// only once its create returns: counted from placed rows alone, fills started together all read the same count and
// all kept the floor (fills 6, floor 1: 6 off the preferred hosts, not 1). Forgotten after FLOOR_PENDING_MS; one
// placed, deleted or failed before then counts by its row instead.
const floorPending = new Map<string, number>();
const FLOOR_PENDING_MS = 10 * 60_000;
// One decision at a time per org, so each reads the ones before it.
const floorTurn = new Map<string, Promise<unknown>>();

/**
 * Whether the fill making pooled browser `browserId` should keep its bucket's floor on the other hosts:
 * the org prefers hosts, its floor (browserWarmPoolFallbackFloorFor) is above 0, and fewer than the floor of
 * the bucket's live pooled browsers (ready or filling, this one aside) sit on a host outside the preferred
 * ones, or are floor fills of this process not placed yet. So the floor holds at any size and any number of
 * fills at once: the first `floor` fills of an empty bucket keep it, the rest go to the preferred hosts.
 */
export async function wantsFloorFill(orgId: string, browserId: string): Promise<boolean> {
  const floor = browserWarmPoolFallbackFloorFor(orgId);
  if (floor <= 0) return false;
  const preferred = await preferredHostIds(orgId);
  if (!preferred.length) return false;
  const decide = async (): Promise<boolean> => {
    const now = Date.now();
    for (const [id, at] of floorPending) if (now - at > FLOOR_PENDING_MS) floorPending.delete(id);
    const [r] = await db.execute(sql`
      SELECT count(*)::int AS n
        FROM browsers p LEFT JOIN sandboxes s ON s.id = p.sandbox_id
       WHERE p.org_id = ${orgId} AND p.id <> ${browserId}
         AND p.pool_key = (SELECT pool_key FROM browsers WHERE id = ${browserId} AND org_id = ${orgId})
         AND p.deleted_at IS NULL AND p.failed_at IS NULL
         AND ((s.host_id IS NOT NULL AND s.deleted_at IS NULL AND s.host_id <> ALL(${textArray(preferred)}))
           OR (s.host_id IS NULL AND p.id = ANY(${textArray([...floorPending.keys()])})))`) as unknown as Array<{ n: number }>;
    const want = Number(r?.n ?? 0) < floor;
    if (want) floorPending.set(browserId, now);
    return want;
  };
  const turn = (floorTurn.get(orgId) ?? Promise.resolve()).catch(() => undefined).then(decide);
  floorTurn.set(orgId, turn);
  try { return await turn; } finally { if (floorTurn.get(orgId) === turn) floorTurn.delete(orgId); }
}
