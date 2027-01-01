// POST /v1/auth/orgs/leave, against a REAL Postgres.
//
// Leaving is the self-service counterpart to DELETE /orgs/members/:userId. That
// route is owner/admin-gated, so before this endpoint existed a plain member
// "leaving" got a 403 and had to ask an owner to evict them.
//
// Integration rather than unit because the two things most worth proving are
// database facts: the membership delete and the API-key revocation land in ONE
// transaction, and the last-owner guard reads a live COUNT. A mocked db would
// assert neither.
//
// The route tree is mounted behind a stub auth middleware — this is testing the
// handler's guards and its SQL, not the credential plumbing that produces
// AuthCtx (which auth.hostrole / auth.adminorg cover).
//
// Run: `bun test src/auth.orgleave.int.test.ts`
import { expect, beforeEach, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import postgres from 'postgres';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import type { AuthCtx } from './auth';

const pg = intPg(2);

// Owned fixtures. Users and memberships have no factory yet (the existing ones
// are billing/compute-shaped), so this suite makes its own and tears them down.
let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

async function makeUser(): Promise<{ id: string; email: string }> {
  const id = uniq('usr_leave');
  const email = `${id}@example.test`;
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Leave Test', ${email}, true, now(), now())`;
  return { id, email };
}

async function addMember(orgId: string, userId: string, role: 'owner' | 'admin' | 'member') {
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
           VALUES (${uniq('mem')}, ${orgId}, ${userId}, ${role}, now())`;
}

async function makeKey(orgId: string, userId: string): Promise<string> {
  const id = uniq('key');
  // `prefix` carries a UNIQUE constraint, so it has to vary per key — a fixed
  // literal here fails only on the second key a test makes, which is exactly the
  // shape of test this file needs (mine revoked, yours not).
  await pg`INSERT INTO api_keys (id, org_id, user_id, name, prefix, hash, scopes, created_at)
           VALUES (${id}, ${orgId}, ${userId}, 'test key', ${'pt_live_' + id}, ${id + '_hash'},
                   ${pg.json(['*'])}, now())`;
  return id;
}

const memberCount = async (orgId: string, userId: string) => {
  const [r] = await pg`SELECT count(*)::int AS n FROM bauth_member
                        WHERE organization_id = ${orgId} AND user_id = ${userId}`;
  return r.n as number;
};
const liveKeyCount = async (orgId: string, userId: string) => {
  const [r] = await pg`SELECT count(*)::int AS n FROM api_keys
                        WHERE org_id = ${orgId} AND user_id = ${userId} AND revoked_at IS NULL`;
  return r.n as number;
};

// Mount the real route tree behind a stub credential.
function appAs(auth: Partial<AuthCtx>) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: '', apiKeyId: null, sessionId: 'sess_test', role: 'org', ...auth } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

const leave = (auth: Partial<AuthCtx>) =>
  appAs(auth).request('/v1/auth/orgs/leave', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });

const created: string[] = [];
const users: string[] = [];
async function org(): Promise<string> {
  const id = await makeOrg(pg);
  created.push(id);
  return id;
}
async function user(): Promise<{ id: string; email: string }> {
  const u = await makeUser();
  users.push(u.id);
  return u;
}

beforeEach(() => { /* each test owns its own org + users */ });

afterAll(async () => {
  if (DB_READY) {
    for (const id of created) {
      await pg`DELETE FROM api_keys WHERE org_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    for (const id of users) await pg`DELETE FROM bauth_user WHERE id = ${id}`;
  }
  await pg.end();
});

describe('POST /v1/auth/orgs/leave', () => {
  dbTest('a member leaves: membership gone, their keys revoked, everyone else untouched', async () => {
    const orgId = await org();
    const owner = await user();
    const me = await user();
    await addMember(orgId, owner.id, 'owner');
    await addMember(orgId, me.id, 'member');
    const myKey = await makeKey(orgId, me.id);
    await makeKey(orgId, owner.id);

    const res = await leave({ orgId, userId: me.id, orgRole: 'member' });
    expect(res.status).toBe(200);
    const body = await res.json() as any;
    expect(body.ok).toBe(true);
    expect(body.revokedApiKeys).toBe(1);

    expect(await memberCount(orgId, me.id)).toBe(0);
    expect(await liveKeyCount(orgId, me.id)).toBe(0);
    // The other member's credentials are none of this operation's business.
    expect(await memberCount(orgId, owner.id)).toBe(1);
    expect(await liveKeyCount(orgId, owner.id)).toBe(1);

    const [revoked] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${myKey}`;
    expect(revoked.revoked_at).not.toBeNull();
  });

  dbTest('leaving is audited against the org being left', async () => {
    const orgId = await org();
    const owner = await user();
    const me = await user();
    await addMember(orgId, owner.id, 'owner');
    await addMember(orgId, me.id, 'member');

    expect((await leave({ orgId, userId: me.id, orgRole: 'member' })).status).toBe(200);
    const [row] = await pg`SELECT action, resource_id, metadata FROM audit_events
                            WHERE org_id = ${orgId} AND action = 'org.member_left' LIMIT 1`;
    expect(row?.action).toBe('org.member_left');
    expect(row.resource_id).toBe(me.id);
    expect(row.metadata.left_role).toBe('member');
  });

  // The guard that keeps an org from being orphaned with zero owners — and, for
  // free, the one that keeps a user inside their own personal org (they are its
  // only owner, so no separate personal-org heuristic is needed).
  dbTest('the last owner cannot leave', async () => {
    const orgId = await org();
    const me = await user();
    await addMember(orgId, me.id, 'owner');
    await makeKey(orgId, me.id);

    const res = await leave({ orgId, userId: me.id, orgRole: 'owner' });
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe('last_owner');
    // Nothing partial happened: still a member, key still live.
    expect(await memberCount(orgId, me.id)).toBe(1);
    expect(await liveKeyCount(orgId, me.id)).toBe(1);
  });

  dbTest('an owner CAN leave when another owner remains', async () => {
    const orgId = await org();
    const a = await user();
    const b = await user();
    await addMember(orgId, a.id, 'owner');
    await addMember(orgId, b.id, 'owner');

    expect((await leave({ orgId, userId: a.id, orgRole: 'owner' })).status).toBe(200);
    expect(await memberCount(orgId, a.id)).toBe(0);
    expect(await memberCount(orgId, b.id)).toBe(1);
  });

  dbTest('an admin can leave without the owner guard applying to them', async () => {
    const orgId = await org();
    const owner = await user();
    const me = await user();
    await addMember(orgId, owner.id, 'owner');
    await addMember(orgId, me.id, 'admin');

    expect((await leave({ orgId, userId: me.id, orgRole: 'admin' })).status).toBe(200);
    expect(await memberCount(orgId, me.id)).toBe(0);
  });

  dbTest('a non-member gets 404, not a silent success', async () => {
    const orgId = await org();
    const stranger = await user();
    const res = await leave({ orgId, userId: stranger.id, orgRole: 'member' });
    expect(res.status).toBe(404);
  });

  // An API key carries no user identity, so there is no membership for it to
  // drop — accepting the call would have to guess whose membership to delete.
  dbTest('a credential with no user is refused', async () => {
    const orgId = await org();
    const res = await leave({ orgId, apiKeyId: 'key_x' });
    expect(res.status).toBe(403);
  });

  // The guard is only worth anything if it survives two owners hitting it at the
  // same instant. Read outside a transaction, both see a count of 2, both pass,
  // and the org is left with zero owners — unrecoverable from inside the
  // product. Exactly one of these must win.
  dbTest('two owners leaving concurrently cannot both succeed', async () => {
    const orgId = await org();
    const a = await user();
    const b = await user();
    await addMember(orgId, a.id, 'owner');
    await addMember(orgId, b.id, 'owner');

    const [r1, r2] = await Promise.all([
      leave({ orgId, userId: a.id, orgRole: 'owner' }),
      leave({ orgId, userId: b.id, orgRole: 'owner' }),
    ]);
    const codes = [r1.status, r2.status].sort();
    expect(codes).toEqual([200, 409]);

    // The real assertion: an owner is still standing.
    const [owners] = await pg`SELECT count(*)::int AS n FROM bauth_member
                               WHERE organization_id = ${orgId} AND role = 'owner'`;
    expect(owners.n).toBe(1);
  });

  // Same race through the eviction door rather than the exit door.
  dbTest('two owners removing each other concurrently cannot both succeed', async () => {
    const orgId = await org();
    const a = await user();
    const b = await user();
    await addMember(orgId, a.id, 'owner');
    await addMember(orgId, b.id, 'owner');

    const remove = (actor: string, target: string) =>
      appAs({ orgId, userId: actor, orgRole: 'owner' })
        .request(`/v1/auth/orgs/members/${target}`, { method: 'DELETE' });

    const [r1, r2] = await Promise.all([remove(a.id, b.id), remove(b.id, a.id)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const [owners] = await pg`SELECT count(*)::int AS n FROM bauth_member
                               WHERE organization_id = ${orgId} AND role = 'owner'`;
    expect(owners.n).toBe(1);
  });
});
