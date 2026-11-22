// POST /v1/auth/orgs/members/invite refuses an inviter whose own email address
// is unverified: 403 { error, code: 'email_unverified' }, before any invite is
// created or mailed. Sign-up proves nothing about an address, and an invite is
// a mail from our domain carrying the inviter's chosen names.
//
// The route as mounted, with db stubbed and createInvite replaced by a counter;
// inviterEmailVerified itself is the real one (invites.ts).

import { beforeEach, expect, mock, test } from 'bun:test';
import { Hono } from 'hono';

let userRows: Array<{ emailVerified: boolean }> = [];
let lookups = 0;
mock.module('../db/client', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => { lookups++; return userRows; } }) }) }),
    execute: async () => [],
  },
  sql: {},
  url: '',
}));
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'invite-verified-test', query: {} as any, finish: async () => {} }),
  audit: async () => {},
  auditRaw: async () => {},
  ctxActor: () => ({}),
}));
const realInvites = await import('../invites');
let created: any[] = [];
mock.module('../invites', () => ({
  ...realInvites,
  createInvite: async (_c: any, input: any) => {
    created.push(input);
    return { ok: true, id: 'inv_1', email: input.email, role: input.role, expiresAt: new Date(0),
             acceptUrl: 'https://app.test/dashboard?invite=inv_1', emailed: false, emailSkipped: true, deduped: false };
  },
}));

const { authRoute } = await import('./auth');

let orgRole = 'owner';
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => {
  c.set('auth', { userId: 'usr_inviter', orgId: 'org_1', role: 'user', orgRole });
  await next();
});
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: err?.name === 'ZodError' ? 'bad_request' : 'internal' }, err?.name === 'ZodError' ? 400 : 500));
app.route('/', authRoute);

const invite = (body: unknown) => app.request('/orgs/members/invite', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

beforeEach(() => { userRows = [{ emailVerified: true }]; lookups = 0; created = []; orgRole = 'owner'; });

test('an unverified inviter is refused 403 email_unverified and nothing is created', async () => {
  for (const rows of [[{ emailVerified: false }], []]) {
    userRows = rows;
    const res = await invite({ email: 'new@example.com', role: 'member' });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'verify your email address before inviting members', code: 'email_unverified' });
  }
  expect(created).toEqual([]);
});

test('a verified inviter invites as before', async () => {
  const res = await invite({ email: 'New@Example.com', role: 'admin' });
  expect(res.status).toBe(200);
  expect(created).toEqual([{ orgId: 'org_1', email: 'new@example.com', role: 'admin', inviterUserId: 'usr_inviter' }]);
});

test('the body is checked first: a malformed invite is the 400 it was, for anyone', async () => {
  userRows = [{ emailVerified: false }];
  const res = await invite({ email: 'not-an-email' });
  expect(res.status).toBe(400);
  expect(lookups).toBe(0);
});

test('the role gate is checked first: a member is the 403 it was, without a lookup', async () => {
  orgRole = 'member';
  const res = await invite({ email: 'new@example.com' });
  expect(res.status).toBe(403);
  expect((await res.json() as any).error).toBe('owner/admin only');
  expect(lookups).toBe(0);
});
