// POST /api/auth/organization/invite-member, driven through the REAL better-auth
// handler against a REAL Postgres, side by side with POST /v1/auth/orgs/members/invite.
//
// Found while fixing #1884: the better-auth route answered 500 in every region,
//
//   The field "createdAt" does not exist in the "invitation" Drizzle schema
//
// better-auth 1.6.24's organization plugin declares invitation.createdAt as a
// required field and its adapter always writes it (adapter.mjs createInvitation),
// but bauth_invitation had neither the column nor the drizzle field. The dashboard
// invites through /v1, so nobody saw it; the better-auth route is public API
// surface (SDKs and agents call /api/auth/* directly) and it could not create a
// single invitation.
//
// The two paths write the same table and are read by the same accept/preview
// routes and the same dashboard link (`/dashboard?invite=<id>`, which only
// recognises `inv_…` ids), so the test that matters is not just "200" but that an
// invitation made by either path is the same row and can be accepted through
// either path.
//
// Both paths refuse an inviter whose own address is unverified (invites.ts
// INVITE_EMAIL_UNVERIFIED), so the owner here verifies first, and a second,
// unverified account is refused on each path.
//
// Run: `bun test src/auth.invitemember.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg } from './test/factories';
import type { AuthCtx } from './auth';

const pg = intPg(2);
const P = `${process.pid}_${Date.now().toString(36)}`;
const password = 'correct horse battery staple';
const ownerEmail = `invite-owner-${P}@example.com`;
// Mixed case on purpose: both paths must store the lowercased address, or the
// email-matched accept on the other path refuses the invitee.
const viaBetterAuthEmail = `Invitee-BA-${P}@Example.com`;
const viaV1Email = `invitee-v1-${P}@example.com`;

// The id shape the dashboard's ?invite= handler accepts (apps/web/app/dashboard/page.tsx).
const DASHBOARD_INVITE_ID = /^inv_[A-Za-z0-9]+$/;

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let authRoute: any;
let INVITE_TTL_MS = 0;
let ownerId = '';
let ownerOrg = '';
let ownerCookie = '';
const userIds: string[] = [];
const orgIds: string[] = [];
let invBetterAuth = '';   // created through /api/auth/organization/invite-member
let invV1 = '';           // created through /v1/auth/orgs/members/invite

function cookieHeader(headers: Headers): string {
  const values = typeof (headers as any).getSetCookie === 'function'
    ? (headers as any).getSetCookie() as string[]
    : [headers.get('set-cookie') ?? ''];
  return values.filter(Boolean).map((value) => value.split(';', 1)[0]).join('; ');
}

async function request(path: string, init: RequestInit = {}) {
  return fetch(`${base}/api/auth${path}`, {
    redirect: 'manual',
    ...init,
    headers: { origin: base, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

async function signUp(email: string, name: string): Promise<{ id: string; org: string; cookie: string }> {
  const res = await request('/sign-up/email', { method: 'POST', body: JSON.stringify({ email, password, name }) });
  if (res.status !== 200) throw new Error(`signup ${email} failed: ${res.status} ${await res.text()}`);
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email.toLowerCase()}`;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id} LIMIT 1`;
  userIds.push(u.id);
  orgIds.push(m.organization_id);
  return { id: u.id, org: m.organization_id, cookie: cookieHeader(res.headers) };
}

function v1As(auth: Partial<AuthCtx>) {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => {
    c.set('auth', { orgId: '', apiKeyId: null, sessionId: 'sess_test', role: 'org', ...auth } as AuthCtx);
    await next();
  });
  app.route('/v1/auth', authRoute);
  return app;
}

const v1Post = (auth: Partial<AuthCtx>, path: string, body: unknown) =>
  v1As(auth).request(`/v1/auth${path}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' },
  });

const invitationRow = async (id: string) => {
  const [r] = await pg`SELECT * FROM bauth_invitation WHERE id = ${id}`;
  return r;
};

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  const port = late.port;
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'invitemember_integration_secret_that_is_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  const { auth } = await import('./auth/index');
  ({ authRoute } = await import('./api/auth'));
  ({ INVITE_TTL_MS } = await import('./invites'));
  server = late.serve((req) => auth.handler(req));

  const owner = await signUp(ownerEmail, 'Invite Owner');
  ownerId = owner.id;
  ownerOrg = owner.org;
  ownerCookie = owner.cookie;
  // The verification link, clicked: only a verified inviter may invite.
  await pg`UPDATE bauth_user SET email_verified = true WHERE id = ${ownerId}`;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    // bauth_member / bauth_invitation cascade with the org; sessions and
    // accounts with the user.
    for (const org of orgIds) await cleanupOrg(pg, org);
    for (const id of userIds) await pg`DELETE FROM bauth_user WHERE id = ${id}`;
  }
  await pg.end();
});

describe('POST /api/auth/organization/invite-member', () => {
  dbTest('creates the invitation (was 500: no createdAt on the invitation model)', async () => {
    const res = await request('/organization/invite-member', {
      method: 'POST',
      headers: { cookie: ownerCookie },
      body: JSON.stringify({ email: viaBetterAuthEmail, role: 'member', organizationId: ownerOrg }),
    });
    const body = await res.json() as any;
    expect({ status: res.status, body }).toMatchObject({ status: 200 });
    expect(body.email).toBe(viaBetterAuthEmail.toLowerCase());
    expect(body.organizationId).toBe(ownerOrg);
    expect(body.inviterId).toBe(ownerId);
    expect(body.status).toBe('pending');
    expect(body.createdAt).toBeTruthy();
    invBetterAuth = body.id;

    const row = await invitationRow(invBetterAuth);
    expect(row).toBeTruthy();
    expect(row.created_at).toBeInstanceOf(Date);
    expect(Math.abs(row.created_at.getTime() - Date.now())).toBeLessThan(60_000);
  });

  dbTest('list-invitations returns it with its createdAt', async () => {
    const res = await request(`/organization/list-invitations?organizationId=${encodeURIComponent(ownerOrg)}`, {
      headers: { cookie: ownerCookie },
    });
    expect(res.status).toBe(200);
    const list = await res.json() as any[];
    const mine = list.find((i) => i.id === invBetterAuth);
    expect(mine).toBeTruthy();
    expect(mine.createdAt).toBeTruthy();
  });
});

describe('both invite paths write the same invitation row', () => {
  dbTest('POST /v1/auth/orgs/members/invite still works and stamps created_at', async () => {
    const res = await v1Post({ orgId: ownerOrg, userId: ownerId, orgRole: 'owner' },
      '/orgs/members/invite', { email: viaV1Email, role: 'member' });
    const body = await res.json() as any;
    expect({ status: res.status, body }).toMatchObject({ status: 200 });
    invV1 = body.id;
    const row = await invitationRow(invV1);
    expect(row.created_at).toBeInstanceOf(Date);
    expect(Math.abs(row.created_at.getTime() - Date.now())).toBeLessThan(60_000);
  });

  dbTest('same columns filled, same id shape, same lifetime', async () => {
    const a = await invitationRow(invBetterAuth);
    const b = await invitationRow(invV1);
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();

    const filled = (r: Record<string, unknown>) => Object.keys(r).filter((k) => r[k] !== null).sort();
    expect(filled(a)).toEqual(filled(b));

    for (const r of [a, b]) {
      expect(r.organization_id).toBe(ownerOrg);
      expect(r.inviter_id).toBe(ownerId);
      expect(r.role).toBe('member');
      expect(r.status).toBe('pending');
      expect(r.email).toBe(String(r.email).toLowerCase());
      // The dashboard link only opens the invite banner for this shape; a
      // better-auth default id (32 random chars, no prefix) would be ignored.
      expect(r.id).toMatch(DASHBOARD_INVITE_ID);
      // One lifetime for one object: better-auth's default is 48 h, ours 7 d.
      const lifetime = r.expires_at.getTime() - r.created_at.getTime();
      expect(Math.abs(lifetime - INVITE_TTL_MS)).toBeLessThan(60_000);
    }
  });
});

describe('an invitation from either path is accepted through either path', () => {
  dbTest('better-auth invite → POST /v1/auth/orgs/invites/accept', async () => {
    const invitee = await signUp(viaBetterAuthEmail, 'Invitee BA');
    const res = await v1Post({ orgId: invitee.org, userId: invitee.id, orgRole: 'owner' },
      '/orgs/invites/accept', { code: invBetterAuth });
    const body = await res.json() as any;
    expect({ status: res.status, body }).toMatchObject({ status: 200, body: { orgId: ownerOrg, role: 'member' } });
    const [m] = await pg`SELECT role FROM bauth_member WHERE organization_id = ${ownerOrg} AND user_id = ${invitee.id}`;
    expect(m?.role).toBe('member');
    expect((await invitationRow(invBetterAuth)).status).toBe('accepted');
  });

  dbTest('/v1 invite → POST /api/auth/organization/accept-invitation', async () => {
    const invitee = await signUp(viaV1Email, 'Invitee V1');
    const res = await request('/organization/accept-invitation', {
      method: 'POST',
      headers: { cookie: invitee.cookie },
      body: JSON.stringify({ invitationId: invV1 }),
    });
    const body = await res.json() as any;
    expect({ status: res.status, body }).toMatchObject({ status: 200 });
    expect(body.member?.organizationId).toBe(ownerOrg);
    const [m] = await pg`SELECT role FROM bauth_member WHERE organization_id = ${ownerOrg} AND user_id = ${invitee.id}`;
    expect(m?.role).toBe('member');
    expect((await invitationRow(invV1)).status).toBe('accepted');
  });
});

describe('an inviter whose address is unverified is refused on both paths', () => {
  dbTest('403 email_unverified, and no invitation row', async () => {
    const fresh = await signUp(`invite-unverified-${P}@example.com`, 'Unverified Owner');
    const target = `invitee-unverified-${P}@example.com`;
    const viaBA = await request('/organization/invite-member', {
      method: 'POST',
      headers: { cookie: fresh.cookie },
      body: JSON.stringify({ email: target, role: 'member', organizationId: fresh.org }),
    });
    expect(viaBA.status).toBe(403);
    expect(((await viaBA.json()) as any).code).toBe('email_unverified');
    const viaV1 = await v1Post({ orgId: fresh.org, userId: fresh.id, orgRole: 'owner' },
      '/orgs/members/invite', { email: target, role: 'member' });
    expect(viaV1.status).toBe(403);
    expect(await viaV1.json()).toEqual({ error: 'verify your email address before inviting members', code: 'email_unverified' });
    expect((await pg`SELECT 1 FROM bauth_invitation WHERE organization_id = ${fresh.org}`).length).toBe(0);
  });
});
