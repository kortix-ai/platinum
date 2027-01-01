// HOST POOLS — named groups of hosts the scheduler places into.
//
// WHY. Kortix's CI-runner org (GitHub Actions runners) wants its CI jobs on a set of fast hosts
// (Ryzen 9950X) and wants those hosts KEPT for it: an ordinary sandbox that did
// not ask for them must never take their capacity. So a pool is not a soft
// preference on a shared fleet, it is a fence.
//
// THE MODEL.
//   - hosts.pool names the pool a host is in. 'general' (the default, and every
//     host that predates pools) is the shared fleet.
//   - Every pool other than 'general' is DEDICATED: only a create that names it
//     is placed there. There is no per-pool "dedicated" flag on purpose — one
//     rule, nothing to misconfigure, and "a pool that anyone can land on" is
//     just the general pool under another name.
//   - A create with `pool: 'fast'` tries the fast pool first. When nothing in it
//     has room, `pool_fallback: 'any'` (the default) retries on the general
//     fleet; 'none' refuses with the ordinary no-capacity 503.
//   - A create with no pool is placed on the general fleet only.
//
// Region, family, runtime, volume, secrets and health gates all still apply
// inside the pool: the pool is one more candidate predicate, not a bypass.
//
// RELOCATION. The request (sandboxes.pool / pool_fallback) is stored on the row
// and every path that re-places an existing sandbox through schedule() — start
// relocation, resume auto-migrate, unarchive, failover, phantom restore, boot
// retry — passes it again, so a pooled box moves within its pool (spilling only
// if its own fallback allows), and a strict one never lands in general. Paths
// that stay pinned to the sandbox's current host (reserveCapacity: /start of a
// resident box, /resize, clone/fork) do not consult the pool at all: the box is
// already where it is, and a pool must never make a stopped sandbox
// unstartable. A create from a host-pinned (non-replicable) template, and a
// ?host= start, are NEW placement on a named host, so scheduleOnHost is given
// the request's tiers there: the pinned host must be in one of them, else the
// create is the same no-capacity 503 that names the fence.
//
// BACKGROUND WORK. The producers that pick hosts on their own are fenced too:
// a template build goes to the general fleet only (pickHealthyBuildHost); the
// seed baker bakes a template's warm snapshot only in general plus the pools
// its owner is granted (seedBaker.bakePoolsFor); the recurring prewarm warms a
// dedicated host only with templates spawned in that pool, and the on-demand
// materialize targets general (templatePrewarm.ts).
//
// The pool the sandbox ACTUALLY landed in is sandboxes.placed_pool, stamped by
// a trigger whenever host_id changes (migration 0135).

import { z } from 'zod';
import { sql } from 'drizzle-orm';

export const GENERAL_POOL = 'general';

export type PoolFallback = 'any' | 'none';

/** A pool name: lowercase, 1-32 of [a-z0-9-], starting alphanumeric. */
export const POOL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const POOL_NAME_MSG = 'a pool name is 1-32 of [a-z0-9-], starting with a letter or digit';

export const poolNameSchema = z.string().trim().toLowerCase().regex(POOL_NAME_RE, POOL_NAME_MSG);
export const poolFallbackSchema = z.enum(['any', 'none']);

/** Is this a dedicated pool (anything but general)? */
export const isDedicatedPool = (pool: string | null | undefined): boolean =>
  !!pool && pool !== GENERAL_POOL;

/**
 * The pool a placement request targets. NULL / '' / 'general' all mean the
 * general fleet, so asking for 'general' explicitly is the same as not asking.
 */
export function normalizePool(pool: string | null | undefined): string | null {
  if (pool == null) return null;
  const p = String(pool).trim().toLowerCase();
  return p && p !== GENERAL_POOL ? p : null;
}

type PoolRequest = { pool?: string | null; poolFallback?: PoolFallback | string | null };

/**
 * The ordered list of pools schedule() tries for a request: the named pool,
 * then general when the fallback allows it. A request with no pool tries only
 * general — which is exactly what keeps dedicated hosts reserved.
 */
export function poolTiers(req: PoolRequest): string[] {
  const pool = normalizePool(req.pool);
  if (!pool) return [GENERAL_POOL];
  return req.poolFallback === 'none' ? [pool] : [pool, GENERAL_POOL];
}

type PoolPlacement = { pool: string | null; poolFallback: PoolFallback; excludeGpuHosts?: true };

/**
 * The pool request of an EXISTING sandbox, for a path that re-places it.
 * Accepts a drizzle row (camelCase) or a raw SQL row (snake_case).
 */
export function poolPlacementOf(row: {
  pool?: string | null; poolFallback?: string | null; pool_fallback?: string | null; metadata?: unknown;
} | null | undefined): PoolPlacement {
  const pool = normalizePool(row?.pool ?? null);
  const fb = row?.poolFallback ?? row?.pool_fallback ?? null;
  // Still in a warm pool (metadata.pool; a claim takes the mark off): a boot
  // retry or a failover of it is as speculative as its fill was.
  const unclaimed = (row?.metadata as { pool?: unknown } | null | undefined)?.pool === true;
  return { pool, poolFallback: fb === 'none' ? 'none' : 'any', ...(unclaimed ? { excludeGpuHosts: true as const } : {}) };
}

/** poolPlacementOf for a sandbox only known by id (raw-SQL relocation paths). */
export async function poolPlacementForSandbox(
  sandboxId: string,
  dbOrTx: { execute: (q: any) => Promise<any> },
): Promise<PoolPlacement> {
  const rows = await dbOrTx.execute(sql`
    SELECT pool, pool_fallback, metadata FROM sandboxes WHERE id = ${sandboxId}`) as any[];
  return poolPlacementOf(rows?.[0] ?? null);
}
