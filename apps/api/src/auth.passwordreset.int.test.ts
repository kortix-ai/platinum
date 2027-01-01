// Password reset, end to end through the REAL better-auth handler and a REAL
// Postgres: request the mail, follow its link the way a browser does, set the
// new password. Only the mail transport is replaced, so the test reads the
// link a person would click.
//
//   - the link lands on the dashboard with ?token= (pinned to the app origin)
//   - the token sets a new password; the old one stops working
//   - every session row is revoked: a reset after a stolen password must end
//     the thief's session too (after the 30 s session cookie cache at most)
//   - the account was never verified, so its API keys are revoked with the
//     sessions and every process is told (auth_invalidations)
//   - an unknown address answers exactly like a known one, and mails nobody
//
// Run: `bun test src/auth.passwordreset.int.test.ts`
import { afterAll, beforeAll, describe, expect, mock } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg } from './test/factories';

const sent: Array<{ to: string; subject: string; text: string; category?: string }> = [];
// Sign-up mails a verification link too; this file is about the reset mails.
const resets = () => sent.filter((m) => m.category === 'password-reset');
const realEmail = await import('./email/client');
mock.module('./email/client', () => ({
  ...realEmail,
  emailEnabled: () => true,
  sendEmail: async (a: any) => { sent.push(a); return { sent: true, skipped: false, status: 200 }; },
}));

const pg = intPg(2);
const email = `reset-${crypto.randomUUID()}@example.com`;
const oldPassword = 'correct horse battery staple';
const newPassword = 'a different horse entirely';
const APP = 'https://app.reset.test';
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let orgId = '';
let oldCookie = '';
// An API key minted by whoever registered the (unverified) address first.
const keyId = `key_reset_${crypto.randomUUID().slice(0, 8)}`;
const keyPrefix = `pt_live_reset${crypto.randomUUID().slice(0, 8)}`;

function cookieHeader(headers: Headers): string {
  return ((headers as any).getSetCookie?.() as string[] ?? [headers.get('set-cookie') ?? ''])
    .filter(Boolean).map((v) => v.split(';', 1)[0]).join('; ');
}
async function request(path: string, init: RequestInit = {}) {
  return fetch(`${base}/api/auth${path}`, {
    redirect: 'manual',
    ...init,
    headers: { origin: base, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}
const signIn = (password: string) =>
  request('/sign-in/email', { method: 'POST', body: JSON.stringify({ email, password }) });

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  const port = late.port;
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_PUBLIC_APP_ORIGIN = APP;
  process.env.PT_AUTH_TRUSTED_ORIGINS = `${base},${APP}`;
  process.env.PT_BAUTH_SECRET = 'passwordreset_integration_secret_that_is_long_enough_12345';
  process.env.PT_SIGNUP_MODE = 'open';
  const { auth } = await import('./auth/index');
  server = late.serve((req) => auth.handler(req));
  const signup = await request('/sign-up/email', {
    method: 'POST', body: JSON.stringify({ email, password: oldPassword, name: 'Reset' }),
  });
  if (signup.status !== 200) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  oldCookie = cookieHeader(signup.headers);
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  userId = u.id;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  orgId = m.organization_id;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name)
           VALUES (${keyId}, ${orgId}, ${userId}, ${keyPrefix}, ${'0'.repeat(64)}, ${pg.json(['*'])}, 'reset test')`;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    await pg`DELETE FROM auth_invalidations WHERE cache_key = ${`apikey:${keyPrefix}`}`;
    await pg`DELETE FROM api_keys WHERE id = ${keyId}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
    if (orgId) await cleanupOrg(pg, orgId);
    await pg`DELETE FROM bauth_verification WHERE identifier LIKE 'reset-password:%' AND value = ${userId}`;
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
  }
  await pg.end();
});

describe('password reset by emailed link', () => {
  let link = '';
  let token = '';
  let resetAt = new Date();

  dbTest('an unknown address answers the same and mails nobody', async () => {
    const r = await request('/request-password-reset', {
      method: 'POST', body: JSON.stringify({ email: `nobody-${crypto.randomUUID()}@example.com`, redirectTo: '/dashboard?reset=1' }),
    });
    expect(r.status).toBe(200);
    expect(resets().length).toBe(0);
  });

  dbTest('requesting a reset mails a link to the account address', async () => {
    const r = await request('/request-password-reset', {
      method: 'POST', body: JSON.stringify({ email, redirectTo: '/dashboard?reset=1' }),
    });
    expect(r.status).toBe(200);
    expect(resets().length).toBe(1);
    expect(resets()[0].to).toBe(email);
    expect(resets()[0].category).toBe('password-reset');
    expect(resets()[0].subject).toBe('Reset your Platinum password');
    link = resets()[0].text.split('\n').find((l) => l.startsWith(`${base}/api/auth/reset-password/`)) ?? '';
    expect(link).not.toBe('');
  });

  dbTest('the link lands on the dashboard, on the app origin, carrying the token', async () => {
    const r = await fetch(link, { redirect: 'manual' });
    expect(r.status).toBe(302);
    const to = new URL(r.headers.get('location')!);
    expect(to.origin).toBe(APP);
    expect(to.pathname).toBe('/dashboard');
    expect(to.searchParams.get('reset')).toBe('1');
    token = to.searchParams.get('token') ?? '';
    expect(token.length).toBeGreaterThan(10);
  });

  dbTest('the token sets the new password, and the old one stops working', async () => {
    const [{ before }] = await pg`SELECT count(*)::int AS before FROM bauth_session WHERE user_id = ${userId}`;
    expect(before).toBeGreaterThan(0);                    // precondition: the signup session exists
    resetAt = new Date();
    const r = await request('/reset-password', { method: 'POST', body: JSON.stringify({ token, newPassword }) });
    expect(r.status).toBe(200);
    expect((await signIn(oldPassword)).status).toBe(401);
    expect((await signIn(newPassword)).status).toBe(200);
  });

  // Revocation deletes the session rows. The signed session cookie cache
  // (auth/index.ts session.cookieCache, 30 s) can still answer for an old
  // cookie until it expires; any lookup that reaches the database refuses it.
  dbTest('the session from before the reset is revoked', async () => {
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM bauth_session WHERE user_id = ${userId} AND created_at < ${resetAt}`;
    expect(n).toBe(0);                                    // only the sign-in after the reset is left
    const r = await request('/get-session?disableCookieCache=true', { headers: { cookie: oldCookie } });
    expect(await r.json()).toBeNull();
  });

  dbTest('the account was unverified, so its API key is revoked and every process is told', async () => {
    const [k] = await pg`SELECT revoked_at FROM api_keys WHERE id = ${keyId}`;
    expect(k.revoked_at).toBeInstanceOf(Date);
    const inv = await pg`SELECT 1 FROM auth_invalidations WHERE cache_key = ${`apikey:${keyPrefix}`}`;
    expect(inv.length).toBe(1);
    const [a] = await pg`SELECT metadata FROM audit_events
                          WHERE org_id = ${orgId} AND action = 'apikey.revoked' AND resource_id = ${keyId}`;
    expect(a?.metadata?.reason).toBe('password_reset_unverified_email');
  });

  dbTest('the token works once', async () => {
    const r = await request('/reset-password', { method: 'POST', body: JSON.stringify({ token, newPassword: 'yet another horse here' }) });
    expect(r.status).toBe(400);
  });
});
