// Which storage nodes are actually usable right now, and the hysteresis that
// decides it.
//
// Mirrors cacheTopology.ts, with one structural difference that matters. A
// cache node's depool is cheap: hosts fall through to object storage and serve
// the same bytes more slowly. A storage node's is not — depooling one removes
// somewhere bytes can be written, and depooling several removes the fleet's
// ability to accept anything at all. So the hysteresis is the same shape and
// deliberately the same size (a fault has to persist to count, and a recovery
// has to persist to be believed), and the eligibility predicate is a read of
// the ONE decided flag rather than a re-derivation from the raw fault fields —
// re-deriving is how a single transient error bypasses the window it exists
// to impose.

import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from './db/client';
import { storageNodes } from './db/schema';

const TOPOLOGY_CACHE_MS = 5_000;

/**
 * How recently a node must have beaten to count as present.
 *
 * Six heartbeat intervals at the agent's five seconds. Wider than the cache
 * fleet's thirty because the consequence of being wrong points the other way:
 * a cache node wrongly dropped costs latency, a storage node wrongly dropped
 * costs a placement that had somewhere to go and now does not.
 */
export const STORAGE_NODE_FRESH_MS = 30_000;

/**
 * Consecutive beats a fault must persist before a node leaves the pool, and
 * clean beats before it comes back.
 *
 * Three is fifteen seconds at a five-second interval — three times the
 * topology cache below it, so a decision is never made and unmade inside one
 * cached window. Repooling needs the same three so a node oscillating between
 * healthy and faulted does not oscillate through the pool with it.
 */
export const STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS = 3;
export const STORAGE_NODE_REPOOL_AFTER_GOOD_BEATS = 3;

type Cached = { expires: number; value: StorageNodeEndpoint[] };
const cache = new Map<string, Cached>();

export type StorageNodeEndpoint = {
  id: string;
  url: string;
  weight: number;
  serviceKind: string;
  failureDomain: string | null;
  zone: string | null;
};

/** Eligible for NEW placement: ready, fresh, and not depooled. */
export function storageNodeEligibleForTopology(
  row: { state: string; lastHeartbeat: Date | null; metadata?: Record<string, unknown> | null },
  now = Date.now(),
): boolean {
  if (row.state !== 'ready') return false;
  if (!row.lastHeartbeat) return false;
  if (now - row.lastHeartbeat.getTime() >= STORAGE_NODE_FRESH_MS) return false;
  return (row.metadata ?? {}).topology_depooled !== true;
}

/** What a node reported about its own storage on one beat. */
export type StorageNodeBeatHealth = {
  diskHealthy?: boolean | null;
  serviceHealthy?: boolean | null;
  storageGuardError?: string | null;
  serveRefusal?: string | null;
};

/** The hysteresis counters, carried in the node's existing jsonb metadata. */
export type StorageNodeDepoolState = {
  consecutive_bad_beats: number;
  consecutive_good_beats: number;
  topology_depooled: boolean;
  depool_reason: string | null;
};

/**
 * A beat is bad when the node itself said something is wrong: its disk turned
 * unhealthy, the pluggable data service it runs reported itself unhealthy, its
 * storage guard could not re-prove the filesystem after a boot, or it latched a
 * local refusal to serve.
 *
 * An ABSENT field is never bad. An agent that predates a field, or a beat that
 * simply did not carry one, must not read as a fault — that is how a fleet
 * mid-roll depools itself, all at once, on the deploy that added the field.
 */
export function storageNodeBeatIsBad(beat: StorageNodeBeatHealth): string | null {
  if (beat.diskHealthy === false) return 'disk_unhealthy';
  if (beat.serviceHealthy === false) return 'service_unhealthy';
  if (typeof beat.storageGuardError === 'string' && beat.storageGuardError.trim() !== '') return 'storage_guard_error';
  if (typeof beat.serveRefusal === 'string' && beat.serveRefusal.trim() !== '') return 'serve_refusal';
  return null;
}

/**
 * Fold one beat into the depool state. Pure, so the thing that can empty a
 * region's writable capacity is testable without a database.
 *
 * The flag only ever flips at the thresholds, so the stored value carries over
 * unchanged in between — a node two bad beats into a three-beat window is still
 * pooled, and a node one good beat into recovery is still depooled.
 */
export function storageNodeDepoolDecision(
  previous: Record<string, unknown> | null | undefined,
  beat: StorageNodeBeatHealth,
): StorageNodeDepoolState {
  const prior = previous ?? {};
  const priorDepooled = prior.topology_depooled === true;
  // The counters live in jsonb the node's own heartbeat contributes to, so they
  // are read defensively: anything that is not a small non-negative integer
  // restarts the window rather than satisfying it. A value of 1e9 in this field
  // must not be able to depool a node on its first bad beat.
  const MAX_COUNT = Math.max(STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS, STORAGE_NODE_REPOOL_AFTER_GOOD_BEATS);
  const count = (key: string): number => {
    const raw = prior[key];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_COUNT) return 0;
    return raw;
  };
  const reason = storageNodeBeatIsBad(beat);
  if (reason) {
    const bad = count('consecutive_bad_beats') + 1;
    const depooled = priorDepooled || bad >= STORAGE_NODE_DEPOOL_AFTER_BAD_BEATS;
    return {
      consecutive_bad_beats: bad,
      consecutive_good_beats: 0,
      topology_depooled: depooled,
      depool_reason: depooled ? reason : null,
    };
  }
  const good = count('consecutive_good_beats') + 1;
  const depooled = priorDepooled && good < STORAGE_NODE_REPOOL_AFTER_GOOD_BEATS;
  return {
    consecutive_bad_beats: 0,
    consecutive_good_beats: good,
    topology_depooled: depooled,
    depool_reason: depooled ? String(prior.depool_reason ?? 'unknown') : null,
  };
}

/**
 * The state a node should be in after this beat, or null to leave it alone.
 *
 * Only the two transitions the machine itself is allowed to drive:
 *   joining  -> ready      the node proved it can serve
 *   ready    -> degraded   the depool window closed on a fault
 *   degraded -> ready      the repool window closed clean
 *
 * Everything else — draining, offline, disabled, removed — is an operator
 * decision and a heartbeat must never overwrite one. That is why this returns
 * a state rather than setting one: a node mid-drain keeps beating, and a beat
 * that wrote `ready` would silently cancel the drain.
 */
export function storageNodeStateAfterBeat(current: string, depooled: boolean): string | null {
  if (current === 'joining') return depooled ? 'degraded' : 'ready';
  if (current === 'ready' && depooled) return 'degraded';
  if (current === 'degraded' && !depooled) return 'ready';
  return null;
}

/**
 * Nodes in a region that may receive new bytes, newest decision first.
 *
 * Bounded cache so a placement storm does not become a query storm; five
 * seconds is short enough that a depool takes effect inside one hysteresis
 * step and long enough to absorb a burst.
 */
export async function storageNodesForRegion(region: string, now = new Date()): Promise<StorageNodeEndpoint[]> {
  const hit = cache.get(region);
  if (hit && hit.expires > now.getTime()) return hit.value;
  const rows = await db.select({
    id: storageNodes.id,
    endpoint: storageNodes.endpoint,
    weight: storageNodes.weight,
    serviceKind: storageNodes.serviceKind,
    failureDomain: storageNodes.failureDomain,
    zone: storageNodes.zone,
  }).from(storageNodes).where(and(
    eq(storageNodes.region, region),
    eq(storageNodes.state, 'ready'),
    gt(storageNodes.lastHeartbeat, new Date(now.getTime() - STORAGE_NODE_FRESH_MS)),
    // IS DISTINCT FROM 'true', never = 'false': a node with no key at all —
    // every node in the fleet the moment this ships, and every node running an
    // agent that predates the flag — must keep being a candidate. Reading a
    // missing key as a fault would depool the whole fleet on deploy.
    sql`(${storageNodes.metadata} ->> 'topology_depooled') IS DISTINCT FROM 'true'`,
  )).orderBy(asc(storageNodes.id));
  const value = rows.map((r) => ({
    id: r.id,
    url: r.endpoint,
    weight: Math.max(1, Number(r.weight) || 1),
    serviceKind: r.serviceKind,
    failureDomain: r.failureDomain,
    zone: r.zone,
  }));
  cache.set(region, { expires: now.getTime() + TOPOLOGY_CACHE_MS, value });
  return value;
}

/**
 * Drop the cached view of every region.
 *
 * Called after an enrollment or a lifecycle change, not only by tests: the
 * cache holds a five-second snapshot that does not know a node just appeared or
 * just left, and a placement made inside that window is made against a fleet
 * that no longer exists.
 */
export function invalidateStorageTopology(): void { cache.clear(); }

export function resetStorageTopologyForTest(): void { invalidateStorageTopology(); }
