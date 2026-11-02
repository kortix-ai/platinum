// flags.signups_paused, end to end: the REAL better-auth handler, a REAL
// Postgres, the flag set the way an operator sets it (setConfig). While it is
// on, a stranger's sign-up is refused and an invited address still gets in;
// off again, strangers sign up. No env change, no release.
//
// Run: `bun test src/auth.signuppause.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg, makeOrg } from './test/factories';
import { K, setConfig, resetConfig, loadConfig } from './config';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let inviteOrg = '';
let inviter = '';
const emails: string[] = [];

async function signUp(email: string) {
  emails.push(email);
  return fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct horse battery staple', name: 'Pause' }),
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  const reservation = Bun.serve({ port: 0, fetch: () => new Response('reserved') });
  const port = reservation.port;
  reservation.stop(true);
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'signuppause-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  await loadConfig();
  const { auth } = await import('./auth/index');
  server = Bun.serve({ port, fetch: (req) => auth.handler(req) });
  inviteOrg = await makeOrg(pg);
  inviter = `usr_pause_${tag}`;
  await pg`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
           VALUES (${inviter}, 'inviter', ${`inviter-${tag}@pause.test`}, true, now(), now())`;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    await resetConfig(K.SIGNUPS_PAUSED, 'auth.signuppause.int').catch(() => {});
    await pg`DELETE FROM bauth_invitation WHERE organization_id = ${inviteOrg}`;
    const users = await pg`SELECT id FROM bauth_user WHERE email IN ${pg(emails.length ? emails : ['-'])}`;
    for (const u of users) {
      const orgs = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${u.id}`;
      for (const o of orgs) { await pg`DELETE FROM audit_events WHERE org_id = ${o.organization_id}`; await cleanupOrg(pg, o.organization_id); }
      await pg`DELETE FROM bauth_user WHERE id = ${u.id}`;
    }
    await pg`DELETE FROM bauth_user WHERE id = ${inviter}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${inviteOrg}`;
    await cleanupOrg(pg, inviteOrg);
  }
  await pg.end();
});

describe('the live signup brake', () => {
  dbTest('ON: a stranger is refused, with the restricted message', async () => {
    await setConfig(K.SIGNUPS_PAUSED, true, 'auth.signuppause.int');
    const r = await signUp(`stranger-${tag}@example.com`);
    expect(r.status).toBe(403);
    expect(JSON.stringify(await r.json())).toContain('Signups are currently restricted');
    const rows = await pg`SELECT 1 FROM bauth_user WHERE email = ${`stranger-${tag}@example.com`}`;
    expect(rows.length).toBe(0);
  });

  dbTest('ON: an invited address still gets in', async () => {
    const email = `invitee-${tag}@example.com`;
    await pg`INSERT INTO bauth_invitation (id, organization_id, email, role, status, expires_at, inviter_id, created_at)
             VALUES (${`inv_${tag}`}, ${inviteOrg}, ${email}, 'member', 'pending', now() + interval '1 day', ${inviter}, now())`;
    expect((await signUp(email)).status).toBe(200);
  });

  dbTest('OFF again: strangers sign up', async () => {
    await resetConfig(K.SIGNUPS_PAUSED, 'auth.signuppause.int');
    expect((await signUp(`stranger2-${tag}@example.com`)).status).toBe(200);
  });
});
