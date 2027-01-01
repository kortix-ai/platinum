// GET /v1/auth/users/:userId/avatar is scoped to the people a caller can
// already see in a roster: itself, members of its org, and operators.
//
// It used to serve ANY user's uploaded photo to ANY authenticated caller — an
// account in one org could pull the avatar of a user in an unrelated org by id
// (security review, avatar IDOR). The dashboard renders other people's avatars
// in exactly one place, the active org's member grid (/orgs/members), so that
// grid, and the caller's own picture, must keep working.
//
// Real Postgres: the scope is a membership EXISTS, which a stubbed DB cannot
// evaluate (profile.test.ts covers the byte serving and ETag behaviour).

import { expect, beforeAll, afterAll } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

const { authRoute } = await import('./auth');

let pg: ReturnType<typeof postgres> | null = null;
let ORG_X = '', ORG_Y = '';
const tag = `${process.pid}_${Date.now().toString(36)}`;
// U1, U2 share org X. U3 is only in org Y. U4 is in no org.
const U1 = `usr_av1_${tag}`, U2 = `usr_av2_${tag}`, U3 = `usr_av3_${tag}`, U4 = `usr_av4_${tag}`;
const USERS = [U1, U2, U3, U4];
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pY7AAAAAElFTkSuQmCC', 'base64');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.route('/', authRoute);
const avatar = async (auth: any, userId: string) => {
  currentAuth = auth;
  return (await app.request(`/users/${userId}/avatar`)).status;
};

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG_X = await makeOrg(pg);
  ORG_Y = await makeOrg(pg);
  for (const u of USERS) {
    await pg`INSERT INTO bauth_user (id, email, name) VALUES (${u}, ${u + '@example.test'}, ${u})`;
    await pg`INSERT INTO bauth_user_avatar (user_id, content_type, data) VALUES (${u}, 'image/png', ${PNG})`;
  }
  for (const [org, u] of [[ORG_X, U1], [ORG_X, U2], [ORG_Y, U3]] as const) {
    await pg`INSERT INTO bauth_member (id, organization_id, user_id, role) VALUES (${`mem_${u}`}, ${org}, ${u}, 'member')`;
  }
});

afterAll(async () => {
  if (!pg) return;
  try {
    await pg`DELETE FROM bauth_member      WHERE user_id IN ${pg(USERS)}`;
    await pg`DELETE FROM bauth_user_avatar WHERE user_id IN ${pg(USERS)}`;
    await pg`DELETE FROM bauth_user        WHERE id      IN ${pg(USERS)}`;
    await cleanupOrg(pg, ORG_X);
    await cleanupOrg(pg, ORG_Y);
  } finally {
    await pg.end();
  }
});

const session = (userId: string, orgId: string) => ({ role: 'org', orgId, userId, orgRole: 'member', apiKeyId: null });

dbTest("a session sees its own avatar and its org-mates', for the member grid", async () => {
  expect(await avatar(session(U1, ORG_X), U1)).toBe(200);
  expect(await avatar(session(U1, ORG_X), U2)).toBe(200);
  // Self works even with no org in common with anyone.
  expect(await avatar(session(U4, ORG_Y), U4)).toBe(200);
});

dbTest("another org's user is a 404, indistinguishable from no avatar", async () => {
  expect(await avatar(session(U1, ORG_X), U3)).toBe(404);
  expect(await avatar(session(U3, ORG_Y), U1)).toBe(404);
  // A user in no org is nobody else's roster entry.
  expect(await avatar(session(U1, ORG_X), U4)).toBe(404);
});

dbTest("an API key is scoped to its own org's members", async () => {
  const key = (orgId: string) => ({ role: 'org', orgId, apiKeyId: 'key_av', scopes: ['*'] });
  expect(await avatar(key(ORG_Y), U3)).toBe(200);
  expect(await avatar(key(ORG_Y), U1)).toBe(404);
});

dbTest('an operator sees any avatar', async () => {
  expect(await avatar({ role: 'admin', orgId: ORG_Y, userId: U3, apiKeyId: null }, U1)).toBe(200);
});
