// The signup trial goes to a VERIFIED mailbox, once. Driven through the REAL
// better-auth HTTP handler against a REAL Postgres: sign-up, then the same
// GET /verify-email a person reaches from the emailed link.
//
//   - an email/password signup gets no trial: its address is unverified
//   - verifying the address grants the trial to the personal org
//   - the same mailbox under another spelling (Gmail dots, +tag, googlemail)
//     signs up and verifies again, and gets nothing
//
// Before, every signup got $10 at once, and with no verification or captcha
// that was an unlimited supply of $10 accounts.
//
// Run: `bun test src/auth.signuptrial.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { createEmailVerificationToken } from 'better-auth/api';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg } from './test/factories';
import { trialEmailKey } from './credits';
import { pendingTrialUsd } from './api/billing';
import { K, loadConfig, setConfig, resetConfig } from './config';

const pg = intPg(2);
// One mailbox, two spellings. No dot inside `tag`, so only the dots added here differ.
const tag = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
const first = `pt.trial.${tag}@gmail.com`;
const second = `pttrial${tag}+again@googlemail.com`;
const password = 'correct horse battery staple';
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
const users: string[] = [];
const orgs: string[] = [];

async function request(path: string, init: RequestInit = {}) {
  return fetch(`${base}/api/auth${path}`, {
    redirect: 'manual',
    ...init,
    headers: { origin: base, 'content-type': 'application/json', ...(init.headers ?? {}) },
  });
}

async function signUp(email: string): Promise<{ userId: string; orgId: string }> {
  const r = await request('/sign-up/email', { method: 'POST', body: JSON.stringify({ email, password, name: 'Trial' }) });
  if (r.status !== 200) throw new Error(`signup failed: ${r.status} ${await r.text()}`);
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email.toLowerCase()}`;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${u.id} AND role = 'owner' LIMIT 1`;
  users.push(u.id);
  orgs.push(m.organization_id);
  return { userId: u.id, orgId: m.organization_id };
}

// The link in the verification mail, followed. 302 back to the dashboard.
async function verify(email: string): Promise<void> {
  const token = await createEmailVerificationToken(process.env.PT_BAUTH_SECRET!, email);
  const r = await request(`/verify-email?token=${token}&callbackURL=/dashboard`);
  if (r.status !== 302) throw new Error(`verify failed: ${r.status} ${await r.text()}`);
}

const trialRows = (orgId: string) =>
  pg`SELECT amount_micros, idempotency_key, stripe_event_id FROM credit_ledger
      WHERE org_id = ${orgId} AND metadata->>'trial' = 'true'`;

// afterEmailVerification grants without awaiting (the hook must not slow the
// redirect), so the row lands a moment later.
async function settle(check: () => Promise<boolean>, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await check()) return; await Bun.sleep(50); }
}

beforeAll(async () => {
  if (!DB_READY) return;
  // The trial ships OFF ($0; users pay, promo codes give credit). This file
  // proves the grant itself, which an operator can switch on.
  await loadConfig();
  await setConfig(K.TRIAL_CREDIT_USD, 10, 'auth.signuptrial.int.test.ts');
  const reservation = Bun.serve({ port: 0, fetch: () => new Response('reserved') });
  const port = reservation.port;
  reservation.stop(true);
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'signuptrial-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  const { auth } = await import('./auth/index');
  server = Bun.serve({ port, fetch: (req) => auth.handler(req) });
});

afterAll(async () => {
  await resetConfig(K.TRIAL_CREDIT_USD, 'auth.signuptrial.int.test.ts').catch(() => {});
  server?.stop(true);
  if (DB_READY) {
    if (orgs.length) await pg`DELETE FROM audit_events WHERE org_id IN ${pg(orgs)}`;
    for (const org of orgs) await cleanupOrg(pg, org);
    for (const id of users) {
      await pg`DELETE FROM bauth_session WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_account WHERE user_id = ${id}`;
      await pg`DELETE FROM bauth_user WHERE id = ${id}`;
    }
  }
  await pg.end();
});

describe('the signup trial waits for a verified mailbox', () => {
  let orgA = '';

  dbTest('an email/password signup gets no trial before it verifies', async () => {
    orgA = (await signUp(first)).orgId;
    await Bun.sleep(200);   // the signup hook runs before the response; give any stray async grant a chance
    expect((await trialRows(orgA)).length).toBe(0);
    expect(await pendingTrialUsd(orgA)).toBe(10);         // the dashboard says what verifying grants
  });

  dbTest('verifying the address grants the trial, keyed on the mailbox', async () => {
    await verify(first);
    await settle(async () => (await trialRows(orgA)).length > 0);
    const rows = await trialRows(orgA);
    expect(rows.length).toBe(1);
    expect(Number(rows[0].amount_micros)).toBe(10_000_000);
    expect(rows[0].stripe_event_id).toBe(`trial:${orgA}`);
    expect(rows[0].idempotency_key).toBe(trialEmailKey(first));
    expect(await pendingTrialUsd(orgA)).toBe(0);          // nothing left to promise
  });

  dbTest('the same mailbox under another spelling gets nothing', async () => {
    expect(trialEmailKey(second)).toBe(trialEmailKey(first));   // precondition: one mailbox
    const { orgId } = await signUp(second);
    await verify(second);
    await Bun.sleep(500);
    expect((await trialRows(orgId)).length).toBe(0);
    expect((await trialRows(orgA)).length).toBe(1);             // and the first grant is untouched
  });
});
