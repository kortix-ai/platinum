// What better-auth's own member routes leave undone.
//
// POST /api/auth/organization/remove-member, /leave and /update-member-role
// write bauth_member through the better-auth adapter and nothing else. The /v1
// twins (api/auth.ts) also revoke the departed user's keys in that org, drop
// their sessions pointed at it, and record every cache key they touch in
// auth_invalidations so other control-plane processes drop their copies. Through
// better-auth none of that happened: a removed member's keys went DORMANT,
// refused only while the user is absent and alive again the moment they are
// re-invited, and every other process kept serving the old member row (and so
// the old role) until its TTL ran out.
//
// These run AFTER better-auth's write. They are not in its transaction, so each
// one re-reads the membership instead of trusting the route: if the user is a
// member again by the time this runs, nothing is revoked.
import { and, eq, isNull, sql } from 'drizzle-orm';
import { dbGlobal } from '../db/global';
import { apiKeys } from '../db/schema';
import { bauthMember, bauthSession } from './schema';
import { authCacheKey, evict } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';

/**
 * The user has left `orgId` (removed or left). Revoke their keys in that org,
 * delete their sessions pointed at it, and record the invalidations, all in one
 * transaction. Returns the counts, for the audit row. A no-op when the user is
 * a member of the org again.
 */
export async function revokeDepartedMember(orgId: string, userId: string): Promise<{ revokedKeys: number; killedSessions: number }> {
  const out = await dbGlobal.transaction(async (tx) => {
    const [still] = await tx.select({ id: bauthMember.id }).from(bauthMember).where(and(
      eq(bauthMember.organizationId, orgId), eq(bauthMember.userId, userId),
    )).limit(1);
    if (still) return { revokedKeys: 0, killedSessions: 0, cacheKeys: [authCacheKey.member(orgId, userId)] };
    const revoked = await tx.update(apiKeys).set({ revokedAt: new Date() }).where(and(
      eq(apiKeys.orgId, orgId), eq(apiKeys.userId, userId), isNull(apiKeys.revokedAt),
    )).returning({ prefix: apiKeys.prefix });
    // Same scope as DELETE /v1/auth/orgs/members/:userId: sessions pointed at
    // this org, or at no org (those resolve through a membership that is gone).
    const killed = await tx.delete(bauthSession).where(and(
      eq(bauthSession.userId, userId),
      sql`(${bauthSession.activeOrganizationId} = ${orgId} OR ${bauthSession.activeOrganizationId} IS NULL)`,
    )).returning({ id: bauthSession.id });
    const cacheKeys = [
      ...revoked.map((r) => authCacheKey.apiKey(r.prefix)),
      authCacheKey.member(orgId, userId),
      ...killed.map((k) => authCacheKey.session(k.id)),
    ];
    await recordAuthInvalidations(tx, cacheKeys);
    return { revokedKeys: revoked.length, killedSessions: killed.length, cacheKeys };
  });
  // After commit, as in api/auth.ts: evicting inside the transaction would let a
  // concurrent load re-cache the pre-commit row.
  for (const k of out.cacheKeys) evict(k);
  return { revokedKeys: out.revokedKeys, killedSessions: out.killedSessions };
}

/** The member row changed (a role update). Every process drops its copy. */
export async function invalidateMember(orgId: string, userId: string): Promise<void> {
  const key = authCacheKey.member(orgId, userId);
  await dbGlobal.transaction((tx) => recordAuthInvalidations(tx, [key]));
  evict(key);
}

/** The user's ban state changed. Every process drops its copy (auth.ts reads it
 *  on the API-key path). */
export async function invalidateUserBan(userId: string): Promise<void> {
  const key = authCacheKey.user(userId);
  await dbGlobal.transaction((tx) => recordAuthInvalidations(tx, [key]));
  evict(key);
}
