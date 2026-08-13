import { and, asc, eq, gt } from 'drizzle-orm';
import { db } from './db/client';
import { cacheNodes } from './db/schema';
import { issueCacheGrant } from './cacheGrant';

const TOPOLOGY_CACHE_MS = 5_000;
const NODE_FRESH_MS = 30_000;

export type RegionalCacheConfig = {
  version: 1;
  region: string;
  endpoints: Array<{ url: string; weight: number }>;
  grant?: string;
  grantExpiresAt?: string;
};

type Cached = { expires: number; value: Array<{ url: string; weight: number }> };
const cache = new Map<string, Cached>();

/** Draining nodes finish already-issued requests but never receive new grants. */
export function cacheNodeEligibleForTopology(state: string): boolean {
  return state === 'ready';
}

async function healthyEndpoints(region: string, now: Date): Promise<Array<{ url: string; weight: number }>> {
  const hit = cache.get(region);
  if (hit && hit.expires > now.getTime()) return hit.value;
  // Only READY and recently heartbeating nodes enter host topology. Draining,
  // disabled, registering and stale nodes disappear after this bounded cache.
  const rows = await db.select({ endpoint: cacheNodes.endpoint, weight: cacheNodes.weight })
    .from(cacheNodes)
    .where(and(
      eq(cacheNodes.region, region),
      eq(cacheNodes.state, 'ready'),
      gt(cacheNodes.lastHeartbeat, new Date(now.getTime() - NODE_FRESH_MS)),
    ))
    .orderBy(asc(cacheNodes.id));
  const value = rows.map(r => ({ url: r.endpoint, weight: Math.max(1, Number(r.weight) || 1) }));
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
