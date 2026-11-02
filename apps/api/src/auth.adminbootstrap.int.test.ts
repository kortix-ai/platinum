// PT_ADMIN_EMAILS makes PLATFORM ADMIN of a proven address only. Real
// better-auth handler, real Postgres, the verification link a person follows.
//
// Granted at creation, the role went to whoever registered a listed address
// first: a typo in the list, or an admin who deleted their account, handed
// platform admin to anyone who guessed the address. Now:
//   - a listed address that signs up unverified gets an account, not the role
//   - following its verification link makes it admin
//   - reconcileAdminEmails() (boot) never promotes an unverified address
//
// Run: `bun test src/auth.adminbootstrap.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { createEmailVerificationToken } from 'better-auth/api';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg } from './test/factories';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
const boss = `boss-${tag}@example.com`;
const squatter = `squat-${tag}@example.com`;
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let reconcileAdminEmails: () => Promise<void>;

const role = async (email: string) => (await pg`SELECT role FROM bauth_user WHERE email = ${email}`)[0]?.role ?? null;
async function signUp(email: string) {
  const r = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct horse battery staple', name: 'Admin' }),
  });
  if (r.status !== 200) throw new Error(`signup failed: ${r.status} ${await r.text()}`);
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
  process.env.PT_BAUTH_SECRET = 'adminbootstrap-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'closed';                                  // the bootstrap must not need open signups
  process.env.PT_ADMIN_EMAILS = `${boss}, ${squatter}`;
  const mod = await import('./auth/index');
  reconcileAdminEmails = mod.reconcileAdminEmails;
  server = Bun.serve({ port, fetch: (req) => mod.auth.handler(req) });
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const email of [boss, squatter]) {
      const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
      if (!u) continue;
      const orgs = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_session WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${u.id}`;
      await pg`DELETE FROM bauth_member WHERE user_id = ${u.id}`;
      for (const o of orgs) { await pg`DELETE FROM audit_events WHERE org_id = ${o.organization_id}`; await cleanupOrg(pg, o.organization_id); }
      await pg`DELETE FROM bauth_user WHERE id = ${u.id}`;
    }
  }
  await pg.end();
});

describe('platform admin needs a proven address', () => {
  dbTest('a listed address signing up unverified gets an account, not the role', async () => {
    await signUp(boss);           // closed signups: the founder bootstrap still lets it in
    await signUp(squatter);
    expect(await role(boss)).not.toBe('admin');
    expect(await role(squatter)).not.toBe('admin');
  });

  dbTest('following the verification link makes it admin', async () => {
    const token = await createEmailVerificationToken(process.env.PT_BAUTH_SECRET!, boss);
    const r = await fetch(`${base}/api/auth/verify-email?token=${token}&callbackURL=/dashboard`, { redirect: 'manual', headers: { origin: base } });
    expect(r.status).toBe(302);
    expect(await role(boss)).toBe('admin');
  });

  dbTest('the boot reconcile never promotes an unverified address', async () => {
    await reconcileAdminEmails();
    expect(await role(squatter)).not.toBe('admin');
    expect(await role(boss)).toBe('admin');
  });
});
