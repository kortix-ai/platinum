// Soft-delete state for an org, as the request path sees it.
//
// Deleting an org writes a row to org_tombstones (beforeDeleteOrganization
// always throws, so a real row delete never happens — the money tables are NO
// ACTION on org_id by design and an actual DELETE would fail loudly).
//
// Until this module existed, that tombstone was consulted by the billing paths
// ONLY: creditGateBlockReason refused new compute, the notify/auto-topup/tier
// sweeps skipped the org. Everything else kept working. A "deleted" org still
// listed, switched, executed, minted fresh API keys and sent invitations —
// which meant deletion revoked nothing an attacker (or a departing member with
// a live session) actually cared about.
//
// Cached because it is consulted on every mutating /v1 request. Fail-OPEN on a
// lookup error, matching billingGate's posture: a DB blip must not turn into a
// platform-wide 410.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { newLoadFence } from './loadFence';
import { forgetCreditGate } from './creditGateCache';

// Asymmetric TTLs, because the two answers carry very different risk.
//
// A cached "deleted" is safe to hold: the org is not coming back without an
// operator, and holding it avoids a query per request.
//
// A cached "not deleted" is a licence to write. Held for 30s it meant a
// tombstone written on one process left every other process accepting writes to
// that org for up to half a minute — measured at 31s. Negative answers are now
// held only long enough to absorb a burst from one client, so the window after a
// delete is seconds rather than tens of seconds, at the cost of one indexed
// EXISTS per org every few seconds on the write path.
const TTL_POSITIVE_MS = 30_000;
const TTL_NEGATIVE_MS = 3_000;
const cache = new Map<string, { tombstoned: boolean; expiresAt: number }>();
// A lookup that read "not deleted" before the tombstone committed must not
// store that answer after invalidateOrgTombstone() ran (loadFence.ts).
const fence = newLoadFence<string>();

/** True when the org has been soft-deleted. Fail-open (false) on any error. */
export async function isOrgTombstoned(orgId: string): Promise<boolean> {
  const hit = cache.get(orgId);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.tombstoned;
  try {
    return await fence.load(orgId, async () => {
      const rows = (await db.execute(sql`
        SELECT EXISTS (SELECT 1 FROM org_tombstones WHERE org_id = ${orgId}) AS tombstoned
      `)) as any[];
      return rows[0]?.tombstoned === true;
    }, (tombstoned) => {
      cache.set(orgId, { tombstoned, expiresAt: now + (tombstoned ? TTL_POSITIVE_MS : TTL_NEGATIVE_MS) });
    });
  } catch (e: any) {
    console.warn(`[org-tombstone] lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return false;
  }
}

/**
 * Drop the memo for an org. Called when a tombstone is written so the block
 * takes effect on the next request instead of one TTL later, and so a restored
 * org is not left blocked. Other processes converge within TTL_NEGATIVE_MS.
 */
export function invalidateOrgTombstone(orgId: string): void {
  cache.delete(orgId);
  fence.invalidate(orgId);
  // The credit gate's admit cache reads the tombstone too (creditGateCache.ts).
  forgetCreditGate(orgId);
}

/** Test seam — drop everything. */
export function _resetOrgTombstoneCache(): void {
  cache.clear();
  fence.invalidateAll();
}
