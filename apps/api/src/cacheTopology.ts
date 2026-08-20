import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { db } from './db/client';
import { cacheNodes } from './db/schema';
import { issueCacheGrant } from './cacheGrant';

const TOPOLOGY_CACHE_MS = 5_000;
const NODE_FRESH_MS = 30_000;

export type RegionalCacheConfig = {
  version: 1;
  region: string;
  endpoints: Array<{ url: string; weight: number; pin?: string[] }>;
  grant?: string;
  grantExpiresAt?: string;
};

type Cached = { expires: number; value: Array<{ url: string; weight: number; pin?: string[] }> };
const cache = new Map<string, Cached>();

const SPKI_PIN_RE = /^[0-9a-f]{64}$/;

/** Draining nodes finish already-issued requests but never receive new grants. */
export function cacheNodeEligibleForTopology(state: string): boolean {
  return state === 'ready';
}

/**
 * How many consecutive beats a node has to report a fault before it leaves
 * host topology, and how many clean ones before it comes back.
 *
 * Three beats is fifteen seconds at the five-second heartbeat interval, which
 * is three times the topology cache's own five. The hysteresis is not a
 * nicety: a node's disk_healthy flips on a single EIO, so acting on one beat
 * would let one transient error darken a node — and, when the transient is
 * regional (a slow NFS mount, a kernel upgrade rolled fleet-wide), darken the
 * region. Hosts fall through to S3 when the cache tier empties, so a wrong
 * depool is not an outage but it IS every host in the region stampeding
 * object storage at once.
 *
 * Repooling needs the same three so a node oscillating between healthy and
 * faulted does not oscillate through host topology with it.
 */
export const CACHE_NODE_DEPOOL_AFTER_BAD_BEATS = 3;
export const CACHE_NODE_REPOOL_AFTER_GOOD_BEATS = 3;

/** What a node reported about its own storage on one beat. */
export type CacheNodeBeatHealth = {
  diskHealthy?: boolean | null;
  storageGuardError?: string | null;
  serveRefusal?: string | null;
};

/** The hysteresis counters, carried in the node's existing jsonb metadata. */
export type CacheNodeDepoolState = {
  consecutive_bad_beats: number;
  consecutive_good_beats: number;
  topology_depooled: boolean;
  depool_reason: string | null;
};

/**
 * A beat is bad when the node itself said something is wrong with its storage:
 * its disk turned unhealthy, its storage guard could not re-prove the
 * filesystem after a boot, or it has latched a local refusal to serve. All
 * three mean a host routed here gets errors or 503s, not chunks.
 *
 * An ABSENT field is never bad. An agent that predates a field, or a beat that
 * simply did not include one, must not be read as a fault — that is how a
 * fleet mid-roll depools itself.
 */
export function cacheNodeBeatIsBad(beat: CacheNodeBeatHealth): string | null {
  if (beat.diskHealthy === false) return 'disk_unhealthy';
  if (typeof beat.storageGuardError === 'string' && beat.storageGuardError.trim() !== '') return 'storage_guard_error';
  if (typeof beat.serveRefusal === 'string' && beat.serveRefusal.trim() !== '') return 'serve_refusal';
  return null;
}

/**
 * Fold one beat into the depool state. Pure, so the thing that can take out a
 * region is testable without a database.
 *
 * The flag only ever flips at the thresholds, so the stored value carries over
 * unchanged in between — a node two bad beats into a three-beat window is
 * still pooled, and a node one good beat into recovery is still depooled.
 */
export function cacheNodeDepoolDecision(
  previous: Record<string, unknown> | null | undefined,
  beat: CacheNodeBeatHealth,
): CacheNodeDepoolState {
  const prior = previous ?? {};
  const priorDepooled = prior.topology_depooled === true;
  // The counters live in jsonb the node's own heartbeat contributes to, so
  // they are read defensively: anything that is not a small positive integer
  // restarts the window rather than satisfying it. A value of 1e9 in this
  // field must not be able to depool a node on its first bad beat.
  const MAX_COUNT = Math.max(CACHE_NODE_DEPOOL_AFTER_BAD_BEATS, CACHE_NODE_REPOOL_AFTER_GOOD_BEATS);
  const count = (key: string): number => {
    const raw = prior[key];
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > MAX_COUNT) return 0;
    return raw;
  };
  const reason = cacheNodeBeatIsBad(beat);
  if (reason) {
    const bad = count('consecutive_bad_beats') + 1;
    const depooled = priorDepooled || bad >= CACHE_NODE_DEPOOL_AFTER_BAD_BEATS;
    return {
      consecutive_bad_beats: bad,
      consecutive_good_beats: 0,
      topology_depooled: depooled,
      depool_reason: depooled ? reason : null,
    };
  }
  const good = count('consecutive_good_beats') + 1;
  const depooled = priorDepooled && good < CACHE_NODE_REPOOL_AFTER_GOOD_BEATS;
  return {
    consecutive_bad_beats: 0,
    consecutive_good_beats: good,
    topology_depooled: depooled,
    depool_reason: depooled ? String(prior.depool_reason ?? 'unknown') : null,
  };
}

/**
 * `metadata.spkiPin` accepts both shapes: a bare string (what /register
 * currently writes — one node reports one current cert) and an array (the
 * eventual rotation-set shape, old+new pins shipped together so a key
 * rotation doesn't race the host's 5s topology cache). Normalising here
 * means a future rotation feature can start writing arrays without a data
 * migration. Anything that isn't exactly 64 lowercase hex chars is DROPPED,
 * never shipped: on the host side a malformed pin rejects the whole
 * endpoint, so a bad value here would silently dark an otherwise-healthy
 * node rather than just losing one stale rotation entry.
 */
function normalizeSpkiPins(raw: unknown): string[] {
  const candidates = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  return candidates.filter((p): p is string => typeof p === 'string' && SPKI_PIN_RE.test(p));
}

async function healthyEndpoints(region: string, now: Date): Promise<Array<{ url: string; weight: number; pin?: string[] }>> {
  const hit = cache.get(region);
  if (hit && hit.expires > now.getTime()) return hit.value;
  // Only READY and recently heartbeating nodes enter host topology. Draining,
  // disabled, registering and stale nodes disappear after this bounded cache.
  //
  // ...and, now, nodes that told us their storage is faulted. Until this
  // predicate existed, disk_healthy and storage_guard_error were recorded on
  // every beat, rendered nowhere, and acted on nowhere: a node whose disk had
  // gone read-only stayed in topology answering every fill with an error, and
  // the only symptom was a region's hit rate falling.
  //
  // The predicate is deliberately `IS DISTINCT FROM 'true'`, never `= 'false'`:
  // a node with no key at all — every node in the fleet, the moment this
  // ships, and every node running an agent that predates the flag — must keep
  // routing. Reading a missing key as a fault would depool the entire fleet on
  // deploy, and a fleet-wide depool is every host in the region falling
  // through to object storage at once.
  //
  // topology_depooled is written by the heartbeat handler behind three-beat
  // hysteresis (see cacheNodeDepoolDecision). This filter must stay a read of
  // that one decided flag rather than a re-derivation from the raw fault
  // fields, or the hysteresis is bypassed and a single transient EIO darkens
  // the node again.
  const rows = await db.select({ endpoint: cacheNodes.endpoint, weight: cacheNodes.weight, metadata: cacheNodes.metadata })
    .from(cacheNodes)
    .where(and(
      eq(cacheNodes.region, region),
      eq(cacheNodes.state, 'ready'),
      gt(cacheNodes.lastHeartbeat, new Date(now.getTime() - NODE_FRESH_MS)),
      sql`(${cacheNodes.metadata} ->> 'topology_depooled') IS DISTINCT FROM 'true'`,
    ))
    .orderBy(asc(cacheNodes.id));
  // The host agent's regionalCacheConfig decodes `pin` as a JSON array of hex
  // strings (a set, not a single value — see normalizeSpkiPins above), and
  // treats a MISSING key as a hard parse rejection, same as a malformed one,
  // never as "skip verification". So this key is omitted entirely (not sent
  // as `pin: []`) whenever there is nothing valid to ship.
  const value = rows.map(r => {
    const pins = normalizeSpkiPins((r.metadata as Record<string, unknown> | null)?.spkiPin);
    return { url: r.endpoint, weight: Math.max(1, Number(r.weight) || 1), ...(pins.length ? { pin: pins } : {}) };
  });
  cache.set(region, { expires: now.getTime() + TOPOLOGY_CACHE_MS, value });
  return value;
}

export async function regionalCacheConfigForHost(hostId: string, region: string, now = new Date()): Promise<RegionalCacheConfig> {
  const endpoints = await healthyEndpoints(region, now);
  if (endpoints.length === 0) return { version: 1, region, endpoints: [] };
  const grant = issueCacheGrant(hostId, region, now);
  // No stable signing key in production means no data-plane topology. This is
  // deliberately an empty config, not an unsigned/static fleet credential.
  if (!grant) return { version: 1, region, endpoints: [] };
  return { version: 1, region, endpoints, grant: grant.token, grantExpiresAt: grant.expiresAt };
}

export function resetCacheTopologyForTest(): void { cache.clear(); }
