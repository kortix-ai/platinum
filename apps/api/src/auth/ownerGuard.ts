// The owner rules of /v1/auth/orgs/*, held on better-auth's organization routes.
//
// PATCH /v1/auth/orgs/members/:userId (api/auth.ts) lets only an OWNER change a
// role, and every /v1 route that takes an owner away (demote, remove, leave)
// counts the owners inside its own write transaction, behind a row lock on the
// owner rows (lockOwnersAndCount below), so two owners acting at once cannot
// both pass on seeing each other and leave the org with none.
//
// better-auth's POST /api/auth/organization/update-member-role checked neither
// the same way. Its permission is `member:update`, which the default `admin`
// role holds, so an admin could promote a member to admin or demote another
// admin, a change /v1 refuses to anyone but an owner. Its last-owner checks,
// there and on /organization/remove-member and /organization/leave, are plain
// reads (crud-members.mjs) taken before a write on another connection, so two
// owners leaving, removing or demoting each other at once both passed.
//
// Role changes and removals are held from organization hooks that run INSIDE
// the library's handler (organizationHooks in auth/index.ts), after its own
// checks and right before its write. /organization/leave calls no such hook,
// so it is checked right after its write (restoreLeaverIfOrphaned, from the
// after hook). The acting user comes from the handler's endpoint context: a
// global hooks.before runs before the bearer plugin's Cookie rewrite is
// applied, so there a bearer caller (SDK, CLI) has no resolvable session yet
// and an owner check would either refuse every bearer caller or wave every one
// through.
import { and, eq, sql } from 'drizzle-orm';
import { APIError } from 'better-auth/api';
import { tryGetCurrentAuthEndpointContext } from '@better-auth/core/context';
import { db } from '../db/client';
import { dbGlobal } from '../db/global';
import { bauthMember } from './schema';
import { authCacheKey, evict } from '../authCache';
import { recordAuthInvalidations } from '../authInvalidation';

/**
 * The org's owner member ids, each row locked FOR UPDATE inside the caller's
 * transaction.
 *
 * A plain `SELECT count(*)` is only correct single-threaded: two owners leaving
 * (or being removed, or demoting each other) at the same moment each read a
 * count of 2, each conclude they are not the last, and each commit, leaving an
 * org with zero owners, which nothing in the product can undo. `FOR UPDATE`
 * serializes those transactions on the owner rows, so the second one re-reads
 * after the first commits and sees the truth.
 *
 * Must be called inside a transaction: outside one, the lock is released the
 * moment the statement returns and the race is exactly as wide as before.
 */
export async function lockOwners(tx: any, orgId: string): Promise<string[]> {
  const rows = await tx.execute(sql`
    SELECT id FROM bauth_member
     WHERE organization_id = ${orgId} AND role = 'owner'
     FOR UPDATE`);
  return (rows as any[]).map((r) => String(r.id));
}

/** How many owners the org has, with every owner row locked (see lockOwners). */
export async function lockOwnersAndCount(tx: any, orgId: string): Promise<number> {
  return (await lockOwners(tx, orgId)).length;
}

/** better-auth stores several roles comma-separated ("owner,admin"). */
export function isOwnerRole(role: unknown): boolean {
  return typeof role === 'string' && role.split(',').map((r) => r.trim()).includes('owner');
}

// The /v1 refusal texts (api/auth.ts), so both surfaces say the same thing.
export const OWNER_ONLY = 'owner only';
export const LAST_OWNER_MESSAGE = Object.freeze({
  demote: "can't demote the last owner — transfer ownership first",
  remove: "can't remove the last owner — transfer ownership first",
  leave: "can't leave as the last owner — transfer ownership or delete the organization first",
});

export function ownerRequiredError(): APIError {
  return new APIError('FORBIDDEN', { message: OWNER_ONLY, code: 'owner_required' });
}

export function lastOwnerError(kind: keyof typeof LAST_OWNER_MESSAGE): APIError {
  return new APIError('CONFLICT', { message: LAST_OWNER_MESSAGE[kind], code: 'last_owner' });
}

/**
 * The user the current better-auth request acts as, or null. Read from the
 * endpoint context better-auth runs every handler in (dispatch.mjs,
 * runWithEndpointContext); its session is the one the route's own session
 * middleware resolved, from the database (auth/cookieCacheGuard.ts).
 */
export function actingUserId(): string | null {
  const ctx = tryGetCurrentAuthEndpointContext() as any;
  const id = ctx?.context?.session?.user?.id ?? ctx?.context?.session?.session?.userId;
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * Refuse unless the acting user is an owner of `orgId`. Fails closed: no
 * acting user, or no membership row, is not an owner.
 */
export async function assertActingOwner(orgId: string): Promise<void> {
  const userId = actingUserId();
  if (!userId) throw ownerRequiredError();
  const [m] = await db.select({ role: bauthMember.role }).from(bauthMember).where(and(
    eq(bauthMember.organizationId, orgId), eq(bauthMember.userId, userId),
  )).limit(1);
  if (!isOwnerRole(m?.role)) throw ownerRequiredError();
}

/**
 * A role change that may take an owner away, committed here under the owner
 * row lock rather than by the library's unlocked write. better-auth then writes
 * the same role again, which changes nothing. Two owners demoting each other at
 * once: the second transaction waits for the first, re-reads one owner, and is
 * refused. Anything that keeps the owner count (a promotion, a change between
 * admin and member) is left to the library as before.
 */
export async function changeRoleUnderOwnerLock(
  member: { id: string; organizationId: string; role: string },
  newRole: string,
): Promise<void> {
  if (!isOwnerRole(member.role) || isOwnerRole(newRole)) return;
  await dbGlobal.transaction(async (tx) => {
    const owners = await lockOwners(tx, String(member.organizationId));
    if (owners.includes(String(member.id)) && owners.length <= 1) throw lastOwnerError('demote');
    await tx.update(bauthMember).set({ role: newRole }).where(eq(bauthMember.id, String(member.id)));
  });
}

/**
 * POST /organization/remove-member of an owner: the delete is committed here,
 * under the owner row lock, from beforeRemoveMember (which better-auth calls
 * after its own checks, right before its delete). The library's delete then
 * finds no row, which it does not treat as an error, and afterRemoveMember
 * revokes as before. Two owners removing each other at once: the second waits,
 * re-reads one owner, and is refused.
 */
export async function removeUnderOwnerLock(member: { id: string; organizationId: string; role: string }): Promise<void> {
  if (!isOwnerRole(member.role)) return;
  await dbGlobal.transaction(async (tx) => {
    const owners = await lockOwners(tx, String(member.organizationId));
    if (owners.includes(String(member.id)) && owners.length <= 1) throw lastOwnerError('remove');
    await tx.delete(bauthMember).where(eq(bauthMember.id, String(member.id)));
  });
}

/**
 * POST /organization/leave, after better-auth's delete: if the leaver was an
 * owner and the org now has no owner, put the leaver's row back and return
 * true (the caller answers 409 last_owner).
 *
 * The strongest guard this route allows, not a lock across its write. The
 * leave handler calls no organization hook, and a global before-hook cannot
 * identify a bearer caller (see the top of this file), so nothing of ours runs
 * between its unlocked last-owner read and its delete. What this closes is the
 * OUTCOME: two owners leaving at once both get past the read and both delete,
 * and the first of them to reach this check finds no owner and is restored.
 * The checks are serialized per org by a transaction-scoped advisory lock (safe
 * behind the transaction pooler), so the second finds the first restored and
 * its own leave stands. lockOwners() also waits on any /v1 or hook transaction
 * still holding an owner row, so a race with those is counted after it commits.
 *
 * What remains: for the milliseconds between the second delete and this
 * restore the org has no owner, and a process that dies inside that window
 * leaves it so. The session the library pointed at no org stays that way; the
 * session resolver falls back to a membership the user still has.
 */
export async function restoreLeaverIfOrphaned(member: unknown): Promise<boolean> {
  const m = member as { id?: unknown; organizationId?: unknown; userId?: unknown; role?: unknown; createdAt?: unknown } | null;
  if (!m?.id || !m.organizationId || !m.userId || !isOwnerRole(m.role)) return false;
  const orgId = String(m.organizationId);
  const userId = String(m.userId);
  const restored = await dbGlobal.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`org-owners:${orgId}`}))`);
    if ((await lockOwners(tx, orgId)).length > 0) return false;
    const createdAt = m.createdAt ? new Date(m.createdAt as string | number | Date) : new Date();
    await tx.insert(bauthMember).values({
      id: String(m.id), organizationId: orgId, userId, role: String(m.role),
      createdAt: Number.isNaN(createdAt.getTime()) ? new Date() : createdAt,
    }).onConflictDoNothing();
    // Another process may have cached the user as gone in the meantime.
    await recordAuthInvalidations(tx, [authCacheKey.member(orgId, userId)]);
    return true;
  });
  if (restored) evict(authCacheKey.member(orgId, userId));
  return restored;
}
