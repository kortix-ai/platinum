// The verification link goes out with the sign-up. REAL better-auth handler,
// REAL Postgres; only the mail transport is replaced, so the test reads the
// link a person would click.
//
// It used to go out only when the user found the Billing strip's button. The
// first outside signup on prod (2026-10-30) never did: no link, no
// verification, stuck on Tier 0.
//
//   - one sign-up, one verification mail, to that address
//   - its link returns to the callbackURL the dashboard sends with the sign-up
//   - following the link verifies the address
//
// Run: `bun test src/auth.signupverifymail.int.test.ts`
import { afterAll, beforeAll, describe, expect, mock } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg } from './test/factories';

const mails: Array<{ to: string; subject: string; text: string; category?: string }> = [];
const realEmail = await import('./email/client');
mock.module('./email/client', () => ({
  ...realEmail,
  emailEnabled: () => true,
  sendEmail: async (a: any) => { mails.push(a); return { sent: true, skipped: false, status: 200 }; },
}));

const pg = intPg(2);
const email = `verify-on-signup-${crypto.randomUUID()}@example.com`;
const APP = 'https://app.verify.test';
const RETURN = `${APP}/dashboard?verified=1&tab=billing`;
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let orgId = '';

beforeAll(async () => {
  if (!DB_READY) return;
  const reservation = Bun.serve({ port: 0, fetch: () => new Response('reserved') });
  const port = reservation.port;
  reservation.stop(true);
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_PUBLIC_APP_ORIGIN = APP;
  process.env.PT_AUTH_TRUSTED_ORIGINS = `${base},${APP}`;
  process.env.PT_BAUTH_SECRET = 'signupverifymail-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  const { auth } = await import('./auth/index');
  server = Bun.serve({ port, fetch: (req) => auth.handler(req) });
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY && userId) {
    if (orgId) await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_member WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
    if (orgId) await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

describe('sign-up mails the verification link', () => {
  dbTest('one sign-up sends one verification mail, and its link verifies the address', async () => {
    const r = await fetch(`${base}/api/auth/sign-up/email`, {
      method: 'POST', redirect: 'manual',
      headers: { origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'correct horse battery staple', name: 'Verify', callbackURL: RETURN }),
    });
    expect(r.status).toBe(200);
    [{ id: userId }] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
    [{ organization_id: orgId }] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;

    const sent = mails.filter((m) => m.to === email);
    expect(sent.map((m) => m.category)).toEqual(['email-verify']);
    const link = sent[0].text.match(/https?:\/\/\S+verify-email\?\S+/)?.[0];
    expect(link).toBeTruthy();
    expect(new URL(link!).searchParams.get('callbackURL')).toBe(RETURN);

    const verify = await fetch(link!, { redirect: 'manual' });
    expect(verify.status).toBe(302);
    expect(verify.headers.get('location')).toBe(RETURN);
    const [u] = await pg`SELECT email_verified FROM bauth_user WHERE id = ${userId}`;
    expect(u.email_verified).toBe(true);
  });
  dbTest('a sign-up that names no return (API, SDK, CLI) still lands on the dashboard', async () => {
    const other = `verify-on-signup-api-${crypto.randomUUID()}@example.com`;
    const r = await fetch(`${base}/api/auth/sign-up/email`, {
      method: 'POST', redirect: 'manual',
      headers: { origin: APP, 'content-type': 'application/json' },
      body: JSON.stringify({ email: other, password: 'correct horse battery staple', name: 'Api' }),
    });
    expect(r.status).toBe(200);
    const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${other}`;
    const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id} LIMIT 1`;
    try {
      const mail = mails.filter((x) => x.to === other)[0];
      const link = mail.text.match(/https?:\/\/\S+verify-email\?\S+/)?.[0];
      expect(new URL(link!).searchParams.get('callbackURL')).toBe(`${APP}/dashboard?verified=1&tab=billing`);
      const verify = await fetch(link!, { redirect: 'manual' });
      expect(verify.status).toBe(302);
      expect(verify.headers.get('location')).toBe(`${APP}/dashboard?verified=1&tab=billing`);
    } finally {
      await pg`DELETE FROM audit_events WHERE org_id = ${m.organization_id}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_user WHERE id = ${u.id}`;
      await cleanupOrg(pg, m.organization_id);
    }
  });
});
