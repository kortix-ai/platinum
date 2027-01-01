// The cookie-session path must fail CLOSED when no org membership resolves.
//
// The bug: authBetterAuthInner() looked up the session's active org, and on a
// miss fell back to "the user's first remaining membership". With ZERO
// memberships that fallback found nothing and the function fell through with
// `resolvedOrgId` still holding the STALE bauth_session.active_organization_id
// — so a member removed from their only org kept a working session scoped to
// the org that had just evicted them. Cookie sessions carry no `scopes`, and
// every gate that reads a non-array `scopes` as "unscoped ⇒ full access" then
// waved them through; only `orgRole` was undefined, which closes a handful of
// routes and nothing else.
//
// Two things have to hold at once, which is what makes this worth pinning:
//   1. no membership ⇒ no AuthCtx (the fix),
//   2. a platform admin with no membership still gets one (the trap — that is
//      the whole admin dashboard, and operators routinely hold no org).
//
// Harness: stub better-auth's getSession + the DB, then call the real
// authenticateRequest() with a cookie header and assert on the AuthCtx.

import { test, expect, mock, describe, beforeEach } from 'bun:test';
import { bauthMember, bauthSession, bauthOrganization } from './auth/schema';

// What auth.api.getSession() returns — i.e. what the (possibly cookie-cached,
// 30 s TTL) signed session payload says.
let sessionPayload: any;
// The authoritative bauth_session row. null = the session has been revoked.
let sessionRow: any;
// Every bauth_member row this user has. The handler runs TWO reads against it:
// one scoped to the session's active org, then the "any membership" fallback.
// The stub below honours that difference (see orgParam) — collapsing them is
// what would hide a regression where the wrong one wins.
let memberships: any[];

// Pull the bound literals out of a drizzle condition so the stub can tell an
// org-scoped membership read from the unscoped fallback.
function boundValues(node: any, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const n of node) boundValues(n, out); return out; }
  if (typeof node.value === 'string') out.push(node.value);
  if (node.queryChunks) boundValues(node.queryChunks, out);
  return out;
}

mock.module('./auth/index', () => ({
  auth: {
    api: {
      getSession: async () => sessionPayload,
    },
  },
}));

mock.module('./db/client', () => {
  const db: any = {
    select: () => {
      let table: any;
      let orgParam: string | undefined;
      const chain: any = {
        from(value: any) { table = value; return this; },
        // The session read joins bauth_user for the platform role; the row
        // below already carries that column, as the real join returns it.
        innerJoin() { return this; },
        where(cond: any) {
          orgParam = boundValues(cond).find((v) => v.startsWith('org_'));
          return this;
        },
        orderBy() { return this; },
        limit() {
          if (table === bauthSession) return Promise.resolve(sessionRow ? [sessionRow] : []);
          if (table === bauthMember) {
            const rows = orgParam
              ? memberships.filter((m) => m.organizationId === orgParam)
              : memberships;
            return Promise.resolve(rows.slice(0, 1));
          }
          // getAdminOrgId()'s tagged-admin-org lookup.
          if (table === bauthOrganization) return Promise.resolve([{ id: 'org_admin' }]);
          return Promise.resolve([]);
        },
      };
      return chain;
    },
    update: () => ({ set: () => ({ where: () => ({ execute: async () => undefined }) }) }),
    insert: () => ({ values: async () => undefined }),
    execute: async () => [],
    transaction: async (fn: any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});

const { authenticateRequest, __resetAdminOrgCacheForTests } = await import('./auth');

const req = () => new Request('https://api.example/v1/sandboxes', {
  headers: { cookie: 'pt.session_token=whatever' },
});
const ctx = () => authenticateRequest(undefined, 'pt.session_token=whatever', req());

// The bauth_session row joined to bauth_user, as the resolver selects it.
const row = (over: Record<string, unknown> = {}) => ({
  activeOrganizationId: 'org_evicted',
  impersonatedBy: null,
  userId: 'usr_1',
  token: 'tok_1',
  platformRole: 'user',
  ...over,
});

beforeEach(() => {
  __resetAdminOrgCacheForTests();
  sessionPayload = {
    user: { id: 'usr_1', role: 'user' },
    session: { id: 'ses_1', token: 'tok_1', activeOrganizationId: 'org_evicted' },
  };
  sessionRow = row();
  memberships = [{ organizationId: 'org_evicted', role: 'member' }];
});

describe('a session with no membership left', () => {
  test('an ordinary user removed from their only org authenticates as nobody', async () => {
    memberships = [];
    expect(await ctx()).toBeNull();
  });

  test('the stale active org is never returned as a scope', async () => {
    // The precise pre-fix shape: {orgId: 'org_evicted', role: 'org',
    // orgRole: undefined}. Anything non-null here is the bug back.
    memberships = [];
    const a = await ctx();
    expect(a?.orgId).not.toBe('org_evicted');
    expect(a).toBeNull();
  });

  test('losing the ACTIVE org but keeping another still resolves to the other', async () => {
    // The fallback is still load-bearing: this is a member of two orgs who was
    // removed from the one their session happened to be pointed at.
    memberships = [{ organizationId: 'org_other', role: 'member' }];
    const a = await ctx();
    expect(a).not.toBeNull();
    expect(a!.orgId).toBe('org_other');
    expect(a!.orgRole).toBe('member');
  });
});

describe('platform admins keep the dashboard', () => {
  test('an admin with zero memberships resolves to the admin org', async () => {
    sessionPayload.user.role = 'admin';
    sessionRow = row({ platformRole: 'admin' });
    memberships = [];
    const a = await ctx();
    expect(a).not.toBeNull();
    expect(a!.role).toBe('admin');
    expect(a!.orgId).toBe('org_admin');
    // No org membership ⇒ no per-org role. The admin gates read `role`.
    expect(a!.orgRole).toBeUndefined();
  });

  test('an admin WITH a membership is unchanged — their own org, their own role', async () => {
    sessionPayload.user.role = 'admin';
    sessionRow = row({ platformRole: 'admin' });
    memberships = [{ organizationId: 'org_evicted', role: 'owner' }];
    const a = await ctx();
    expect(a!.orgId).toBe('org_evicted');
    expect(a!.orgRole).toBe('owner');
    expect(a!.role).toBe('admin');
  });

  test('impersonation of a member still resolves, and carries impersonatedBy', async () => {
    sessionRow = row({ impersonatedBy: 'usr_operator' });
    const a = await ctx();
    expect(a).not.toBeNull();
    expect(a!.impersonatedBy).toBe('usr_operator');
    expect(a!.orgId).toBe('org_evicted');
  });

  test('impersonating a NON-admin with no memberships resolves to nobody, not the admin org', async () => {
    // The impersonator's privilege must not leak into the impersonated user's
    // scope: the target has no org, so there is nothing to act in.
    sessionRow = row({ impersonatedBy: 'usr_operator' });
    memberships = [];
    expect(await ctx()).toBeNull();
  });
});

// Whoever holds PT_BAUTH_SECRET can make getSession() return ANY payload: the
// cookie cache is an HMAC over JSON with that one secret, served with no
// database read. So the payload may name the session, but identity and
// privilege must come from the bauth_session row and bauth_user. Each case
// below is a payload such a holder could sign; each one authenticated (as the
// victim, or as platform admin) before the resolver bound the cookie to its row.
describe('a forged cookie-cache payload cannot choose who it is', () => {
  test('no session id: refused, not waved past the row check', async () => {
    // The worst shape: with no id the row check was skipped entirely, so the
    // payload's own user id, role and active org were believed as written.
    sessionPayload = {
      user: { id: 'usr_victim', role: 'admin' },
      session: { token: 'tok_any', activeOrganizationId: 'org_victim' },
    };
    memberships = [{ organizationId: 'org_victim', role: 'owner' }];
    expect(await ctx()).toBeNull();
  });

  test('no token: refused', async () => {
    delete sessionPayload.session.token;
    expect(await ctx()).toBeNull();
  });

  test("a real session id with a token that is not that session's: refused", async () => {
    // Session ids are not secrets; tokens are.
    sessionPayload.session.token = 'tok_guessed';
    expect(await ctx()).toBeNull();
  });

  test('a real session wearing another user id: refused', async () => {
    sessionPayload.user.id = 'usr_victim';
    memberships = [{ organizationId: 'org_evicted', role: 'owner' }];
    expect(await ctx()).toBeNull();
  });

  test('payload says admin, the user row does not, no org: refused', async () => {
    sessionPayload.user.role = 'admin';
    memberships = [];
    expect(await ctx()).toBeNull();
  });

  test('payload says admin, the user row does not, with an org: an org member, not an admin', async () => {
    sessionPayload.user.role = 'admin';
    const a = await ctx();
    expect(a).not.toBeNull();
    expect(a!.role).toBe('org');
    expect(a!.orgRole).toBe('member');
  });

  test('the payload cannot pick the active org either: the row does', async () => {
    sessionPayload.session.activeOrganizationId = 'org_victim';
    memberships = [
      { organizationId: 'org_evicted', role: 'member' },
      { organizationId: 'org_victim', role: 'owner' },
    ];
    const a = await ctx();
    expect(a!.orgId).toBe('org_evicted');
    expect(a!.orgRole).toBe('member');
  });

  test('the role comes from the user row even when the payload is stale the other way', async () => {
    // A promotion made inside the 30 s cookie window is honoured at once.
    sessionRow = row({ platformRole: 'admin' });
    memberships = [];
    const a = await ctx();
    expect(a!.role).toBe('admin');
    expect(a!.orgId).toBe('org_admin');
  });
});

describe('a revoked session row', () => {
  test('a session id with no bauth_session row authenticates as nobody', async () => {
    // better-auth serves the signed cookie-cache payload for up to 30 s after
    // the row is deleted (sign-out-everywhere, admin revoke, member removal).
    // Believing it made revocation eventually-consistent; this makes it immediate.
    sessionRow = null;
    expect(await ctx()).toBeNull();
  });

  test('deleting the row beats even a still-valid membership', async () => {
    sessionRow = null;
    memberships = [{ organizationId: 'org_evicted', role: 'owner' }];
    expect(await ctx()).toBeNull();
  });

  test('a live row still authenticates (the control)', async () => {
    const a = await ctx();
    expect(a).not.toBeNull();
    expect(a!.sessionId).toBe('ses_1');
    expect(a!.orgId).toBe('org_evicted');
  });
});

describe('no session at all', () => {
  test('getSession returning nothing is still just null', async () => {
    sessionPayload = null;
    expect(await ctx()).toBeNull();
  });
});
