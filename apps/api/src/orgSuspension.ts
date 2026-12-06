// Suspension state for an org, as the request path sees it.
//
// A suspension is the REVERSIBLE counterpart to the tombstone in orgTombstone.ts.
// Deletion is permanent and revokes the tenant; a suspension freezes it: reads
// stay open, running sandboxes keep running, but no new spend and no mutations
// until it lifts. Before this existed the only lever against an abusive or
// delinquent org was archival, which is not a thing you undo.
//
// Rows are written only by the admin surface (api/admin.ts). See the schema
// comment on orgSuspensions for why this is a table and not a metadata flag.
//
// Cached because it is consulted on every mutating /v1 request, with the same
// asymmetric TTLs and the same fail-OPEN posture as isOrgTombstoned — a DB blip
// must not turn into a platform-wide 403.
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { newLoadFence } from './loadFence';
import { forgetCreditGate } from './creditGateCache';

type OrgSuspension = {
  reason: string;
  expiresAt: Date;
  cleanupGraceHours: number | null;
};

// Same reasoning as orgTombstone's pair. A cached "suspended" is safe to hold:
// only an operator lifts it early, and holding it avoids a query per request.
// A cached "not suspended" is a licence to write, so it is held only long enough
// to absorb one client's burst — a suspension written on one process takes
// effect everywhere within seconds rather than tens of seconds.
const TTL_POSITIVE_MS = 30_000;
const TTL_NEGATIVE_MS = 3_000;
const cache = new Map<string, { value: OrgSuspension | null; expiresAt: number }>();
// A lookup that read the old answer before a suspend/lift committed must not
// store it after invalidateOrgSuspension() ran (loadFence.ts).
const fence = newLoadFence<string>();

/**
 * The org's live suspension, or null when it is not suspended. Fail-open (null)
 * on any error.
 *
 * Expiry is enforced in the predicate, not by a sweep: a suspension whose
 * expires_at has passed simply stops matching, so it lifts itself with no
 * operator action and no background job to get stuck.
 */
export async function getOrgSuspension(orgId: string): Promise<OrgSuspension | null> {
  const hit = cache.get(orgId);
  const now = Date.now();
  if (hit && hit.expiresAt > now) return hit.value;
  try {
    return await fence.load(orgId, async () => {
      const rows = (await db.execute(sql`
        SELECT reason, expires_at, cleanup_grace_hours
          FROM org_suspensions
         WHERE org_id = ${orgId} AND expires_at > now()
         LIMIT 1
      `)) as any[];
      const row = rows[0];
      const value: OrgSuspension | null = row
        ? {
            reason: String(row.reason),
            expiresAt: new Date(row.expires_at),
            cleanupGraceHours: row.cleanup_grace_hours == null ? null : Number(row.cleanup_grace_hours),
          }
        : null;
      return value;
    }, (value) => {
      // Never hold a positive past the row's OWN expiry: a suspension ending in 5s
      // cached for 30s would keep refusing writes for 25s after it lifted, which
      // reads to the tenant as the expiry silently not working.
      const ttlEnd = now + (value ? TTL_POSITIVE_MS : TTL_NEGATIVE_MS);
      const expiresAt = value ? Math.min(ttlEnd, value.expiresAt.getTime()) : ttlEnd;
      cache.set(orgId, { value, expiresAt });
    });
  } catch (e: any) {
    console.warn(`[org-suspension] lookup failed for ${orgId} (fail-open): ${e?.message ?? e}`);
    return null;
  }
}

/** Convenience predicate for call sites that only need the yes/no. */
export async function isOrgSuspended(orgId: string): Promise<boolean> {
  return (await getOrgSuspension(orgId)) !== null;
}

/**
 * The 403 body for a suspended org, shared by every refusing call site so the
 * shape can't drift across the eight spawn gates in api/sandboxes.ts and the two
 * middlewares in server.ts.
 *
 * Falls back to a bare code when the row has vanished between the gate's own
 * lookup and this one (a suspension expiring or being lifted in that window).
 * The caller has already decided to refuse; re-deciding here on a race would be
 * worse than an error message with one less detail in it.
 */
export async function suspendedResponse(c: any, orgId: string) {
  const s = await getOrgSuspension(orgId);
  return c.json({
    error: s ? `this organization is suspended: ${s.reason}` : 'this organization is suspended',
    code: 'organization_suspended',
    ...(s ? { reason: s.reason, expiresAt: s.expiresAt.toISOString() } : {}),
  }, 403);
}

/**
 * Drop the memo for an org. Called when a suspension is written or lifted so the
 * change takes effect on the next request instead of one TTL later. Other
 * processes converge within TTL_NEGATIVE_MS (lift) / TTL_POSITIVE_MS (suspend).
 */
export function invalidateOrgSuspension(orgId: string): void {
  cache.delete(orgId);
  fence.invalidate(orgId);
  // The credit gate's admit cache reads suspension too (creditGateCache.ts).
  forgetCreditGate(orgId);
}

/** Test seam — drop everything. */
export function _resetOrgSuspensionCache(): void {
  cache.clear();
  fence.invalidateAll();
}
