// PATCH /v1/auth/orgs/invites/:id and GET /v1/auth/orgs/invites/received(/count),
// against a REAL Postgres.
//
// Editing a pending invite exists so a wrong role can be corrected without
// revoking a link the recipient may already have open. The interesting parts are
// all boundary conditions — org scoping, invite status, and the expiry ceiling
// that stops this endpoint from becoming a way to mint a permanent org-access
// link — so they are asserted against real rows rather than a mock.
//
// The count endpoint is here too because its whole reason for existing is that
// it must agree with the list it shadows; the test that matters is the one that
// runs both against the same fixtures.
//
// Run: `bun test src/auth.inviteupdate.int.test.ts`
import { expect, afterAll, describe } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { authRoute } from './api/auth';
import { INVITE_TTL_MS } from './invites';
import type { AuthCtx } from './auth';

const pg = intPg(2);

let seq = 0;
const uniq = (p: string) => `${p}_${process.pid}_${Date.now().toString(36)}_${seq++}`;

const orgs: string[] = [];
const users: string[] = [];

async function org(): Promise<string> {
  const id = await makeOrg(pg);
  orgs.push(id);
  return id;
}

async function user(verified = true): Promise<{ id: string; email: string }> {
  const id = uniq('usr_inv');
  const email = `${id}@example.test`;
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${id}, 'Invite Test', ${email}, ${verified}, now(), now())`;
  users.push(id);
  return { id, email };
}

// bauth_invitation.inviter_id is NOT NULL and FKs a real user, so the suite
// keeps one sender around rather than inventing an id per invite.
let inviterId = '';
async function inviter(): Promise<string> {
  if (!inviterId) inviterId = (await user()).id;
  return inviterId;
}

async function invite(orgId: string, opts: {
  email?: string; role?: string; status?: string; expiresInMs?: number; inviterId?: string;
} = {}): Promise<string> {
  const id = uniq('inv');
  const expires = new Date(Date.now() + (opts.expiresInMs ?? INVITE_TTL_MS));
  await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id)
           VALUES (${id}, ${orgId}, ${opts.email ?? `${id}@example.test`}, ${opts.role ?? 'member'},
                   ${opts.status ?? 'pending'}, ${expires}, ${opts.inviterId ?? await inviter()})`;
  return id;
}

function appAs(auth: Partial<AuthCtx>) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: '', apiKeyId: null, role: 'org', ...auth } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

const patch = (auth: Partial<AuthCtx>, id: string, body: unknown) =>
  appAs(auth).request(`/v1/auth/orgs/invites/${id}`, {
    method: 'PATCH', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });

const row = async (id: string) => {
  const [r] = await pg`SELECT role, status, expires_at FROM bauth_invitation WHERE id = ${id}`;
  return r;
};

afterAll(async () => {
  if (DB_READY) {
    for (const id of orgs) {
      await pg`DELETE FROM bauth_invitation WHERE organization_id = ${id}`;
      await pg`DELETE FROM bauth_member WHERE organization_id = ${id}`;
      await cleanupOrg(pg, id);
    }
    for (const id of users) await pg`DELETE FROM bauth_user WHERE id = ${id}`;
  }
  await pg.end();
});

describe('PATCH /v1/auth/orgs/invites/:id', () => {
  dbTest('an owner can change the role a pending invite grants', async () => {
    const orgId = await org();
    const id = await invite(orgId, { role: 'member' });
    const res = await patch({ orgId, userId: 'u', orgRole: 'owner' }, id, { role: 'admin' });
    expect(res.status).toBe(200);
    expect((await res.json() as any).role).toBe('admin');
    expect((await row(id)).role).toBe('admin');
  });

  dbTest('an admin can extend the expiry', async () => {
    const orgId = await org();
    const id = await invite(orgId, { expiresInMs: 60_000 });
    const target = new Date(Date.now() + 3 * 86_400_000);
    const res = await patch({ orgId, userId: 'u', orgRole: 'admin' }, id, { expiresAt: target.toISOString() });
    expect(res.status).toBe(200);
    const after = await row(id);
    expect(new Date(after.expires_at).getTime()).toBe(target.getTime());
    expect(after.role).toBe('member');          // untouched fields stay untouched
  });

  dbTest('a plain member cannot edit invites', async () => {
    const orgId = await org();
    const id = await invite(orgId);
    const res = await patch({ orgId, userId: 'u', orgRole: 'member' }, id, { role: 'admin' });
    expect(res.status).toBe(403);
    expect((await row(id)).role).toBe('member');
  });

  // Scoped to the caller's own org, and absent rather than forbidden — a
  // 403 here would confirm that someone else's invite id exists.
  dbTest("another org's invite reads as not found", async () => {
    const mine = await org();
    const theirs = await org();
    const id = await invite(theirs, { role: 'member' });
    const res = await patch({ orgId: mine, userId: 'u', orgRole: 'owner' }, id, { role: 'admin' });
    expect(res.status).toBe(404);
    expect((await row(id)).role).toBe('member');
  });

  dbTest('an already-accepted invite is refused', async () => {
    const orgId = await org();
    const id = await invite(orgId, { status: 'accepted' });
    const res = await patch({ orgId, userId: 'u', orgRole: 'owner' }, id, { role: 'admin' });
    expect(res.status).toBe(409);
    expect((await res.json() as any).code).toBe('invite_not_pending');
  });

  dbTest('an expiry in the past is refused', async () => {
    const orgId = await org();
    const id = await invite(orgId);
    const res = await patch({ orgId, userId: 'u', orgRole: 'owner' }, id,
      { expiresAt: new Date(Date.now() - 60_000).toISOString() });
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe('invalid_expiry');
  });

  // Without this ceiling the endpoint mints a permanent org-access link, which
  // is a worse credential than an API key and one nobody would go looking for.
  dbTest('an expiry beyond the standard invite TTL is refused', async () => {
    const orgId = await org();
    const id = await invite(orgId);
    const res = await patch({ orgId, userId: 'u', orgRole: 'owner' }, id,
      { expiresAt: new Date(Date.now() + INVITE_TTL_MS + 86_400_000).toISOString() });
    expect(res.status).toBe(400);
    expect((await res.json() as any).code).toBe('expiry_too_far');
  });

  dbTest('an empty patch is refused rather than silently succeeding', async () => {
    const orgId = await org();
    const id = await invite(orgId);
    const res = await patch({ orgId, userId: 'u', orgRole: 'owner' }, id, {});
    expect(res.status).toBe(400);
  });

  dbTest('editing is audited with the before and after role', async () => {
    const orgId = await org();
    const id = await invite(orgId, { role: 'member' });
    expect((await patch({ orgId, userId: 'u', orgRole: 'owner' }, id, { role: 'admin' })).status).toBe(200);
    const [ev] = await pg`SELECT action, metadata FROM audit_events
                           WHERE org_id = ${orgId} AND action = 'org.invite_updated' LIMIT 1`;
    expect(ev?.action).toBe('org.invite_updated');
    expect(ev.metadata.role).toBe('admin');
    expect(ev.metadata.previous_role).toBe('member');
  });
});

describe('GET /v1/auth/orgs/invites/received/count', () => {
  const count = async (auth: Partial<AuthCtx>) => {
    const res = await appAs(auth).request('/v1/auth/orgs/invites/received/count');
    return { status: res.status, body: await res.json() as any };
  };
  const list = async (auth: Partial<AuthCtx>) => {
    const res = await appAs(auth).request('/v1/auth/orgs/invites/received');
    return await res.json() as any[];
  };

  // The one assertion that justifies the endpoint: a count that disagrees with
  // its own list would have the dashboard badge advertising invitations the
  // panel then fails to show.
  dbTest('the count matches the list it shadows, across every liveness rule', async () => {
    const home = await org();
    const a = await org();
    const b = await org();
    const joined = await org();
    const me = await user();
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
             VALUES (${uniq('mem')}, ${joined}, ${me.id}, 'member', now())`;

    await invite(a, { email: me.email });                                   // live
    await invite(b, { email: me.email });                                   // live
    await invite(a, { email: me.email, status: 'rejected' });               // not pending
    await invite(b, { email: me.email, expiresInMs: -60_000 });             // expired
    await invite(joined, { email: me.email });                              // already a member
    await invite(a, { email: 'someone.else@example.test' });                // not mine

    const auth = { orgId: home, userId: me.id, orgRole: 'member' as const };
    const { status, body } = await count(auth);
    expect(status).toBe(200);
    expect(body.count).toBe(2);
    expect((await list(auth)).length).toBe(body.count);
  });

  // Password signup never proves the address and an invited email may sign up,
  // so listing by email alone handed the accept code to whoever registered it.
  dbTest('an unverified address sees no invites', async () => {
    const home = await org();
    const a = await org();
    const me = await user(false);
    await invite(a, { email: me.email });
    const auth = { orgId: home, userId: me.id, orgRole: 'member' as const };
    expect((await count(auth)).body.count).toBe(0);
    expect(await list(auth)).toEqual([]);
  });

  dbTest('a credential with no user is refused', async () => {
    const home = await org();
    const { status } = await count({ orgId: home, apiKeyId: 'key_x' });
    expect(status).toBe(403);
  });
});
