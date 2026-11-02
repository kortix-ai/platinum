// Deleting an account cannot strand a team org without an owner. Real
// better-auth handler, real Postgres, POST /delete-user as the dashboard's
// DangerZone sends it.
//
// Leave, remove and demote already refuse to drop an org's last owner
// (api/auth.ts). Account deletion did not: the only owner of a team org could
// delete their account and the remaining members were left with zero owners.
// beforeDelete now refuses with 409 last_owner, and lets the deletion through
// once someone else owns the org.
//
// Run: `bun test src/auth.deleteuserlastowner.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
const email = `last-owner-${tag}@example.com`;
const password = 'correct horse battery staple';
const memberId = `user_member_${tag}`;
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let personalOrg = '';
let teamOrg = '';
let cookie = '';

const req = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${base}/api/auth${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

beforeAll(async () => {
  if (!DB_READY) return;
  const reservation = Bun.serve({ port: 0, fetch: () => new Response('reserved') });
  const port = reservation.port;
  reservation.stop(true);
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'deleteuserlastowner-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  const { auth } = await import('./auth/index');
  server = Bun.serve({ port, fetch: (r) => auth.handler(r) });
  const signup = await req('/sign-up/email', { email, password, name: 'Last Owner' });
  if (signup.status !== 200) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  cookie = ((signup.headers as any).getSetCookie?.() as string[]).map((v) => v.split(';', 1)[0]).join('; ');
  [{ id: userId }] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  [{ organization_id: personalOrg }] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  // A team org: the user owns it, one other person is a plain member.
  teamOrg = await makeOrg(pg);
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${memberId}, 'Member', ${`member-${tag}@example.com`}, true, now(), now())`;
  await pg`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at) VALUES
           (${`mem_o_${tag}`}, ${teamOrg}, ${userId}, 'owner', now()),
           (${`mem_m_${tag}`}, ${teamOrg}, ${memberId}, 'member', now())`;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    await pg`DELETE FROM auth_invalidations WHERE cache_key LIKE ${'%' + userId + '%'}`;
    for (const org of [personalOrg, teamOrg]) if (org) await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_member WHERE user_id IN (${userId}, ${memberId})`;
    await pg`DELETE FROM bauth_user WHERE id IN (${userId}, ${memberId})`;
    for (const org of [personalOrg, teamOrg]) if (org) await cleanupOrg(pg, org);
  }
  await pg.end();
});

describe('POST /delete-user and the last owner of a team org', () => {
  dbTest('the last owner of an org with other members is refused, and nothing is removed', async () => {
    const r = await req('/delete-user', { password }, { cookie });
    expect(r.status).toBe(409);
    const body = await r.json() as { code?: string; message?: string };
    expect(body.code).toBe('last_owner');
    expect(body.message).toContain('Transfer ownership');
    expect((await pg`SELECT 1 FROM bauth_user WHERE id = ${userId}`).length).toBe(1);
    const roles = await pg`SELECT organization_id, role FROM bauth_member WHERE user_id = ${userId} ORDER BY organization_id`;
    expect(roles.length).toBe(2);   // the refusal rolled back: both memberships stand
  });

  dbTest('with a second owner, the deletion goes through and the org keeps its owner', async () => {
    await pg`UPDATE bauth_member SET role = 'owner' WHERE organization_id = ${teamOrg} AND user_id = ${memberId}`;
    const r = await req('/delete-user', { password }, { cookie });
    expect(r.status).toBe(200);
    expect((await pg`SELECT 1 FROM bauth_user WHERE id = ${userId}`).length).toBe(0);
    const left = await pg`SELECT user_id, role FROM bauth_member WHERE organization_id = ${teamOrg}`;
    expect(left.map((m) => ({ ...m }))).toEqual([{ user_id: memberId, role: 'owner' }]);
    const inv = await pg`SELECT 1 FROM auth_invalidations WHERE cache_key = ${`member:${teamOrg}:${userId}`}`;
    expect(inv.length).toBeGreaterThan(0);   // other control planes drop the cached membership
  });
});
