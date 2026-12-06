// End-to-end proof for beforeDeleteOrganization (auth/index.ts), driven through
// the REAL better-auth HTTP handler against a REAL Postgres — a unit test that
// calls the hook function directly cannot prove the thing that actually matters
// here: that hitting POST /api/auth/organization/delete no longer throws a raw
// foreign-key error, that a tombstone lands, that the org row survives (its own
// tombstone FK-references it), and that the tombstoned org is then genuinely
// excluded by the SAME predicate billingNotify.ts / autoTopup.ts / api/admin.ts
// already gate on.
//
// Two orgs, matching the two states the task called out:
//   - the SIGNUP org      → gets the $10 trial grant once its address verifies
//                           (afterEmailVerification → grantTrialCredits), so it has
//                           a real credit_ledger + credit_accounts row. This is the
//                           "org WITH billing rows" case that used to 23503.
//   - a SECOND created org → POST /organization/create never grants trial credits
//                           (that only happens at signup), so it has none. This is
//                           the "org with NO billing rows" case.
//
// Run: `bun test src/auth.orgdelete.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { createEmailVerificationToken } from 'better-auth/api';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';
import { cleanupOrg, makeOrg } from './test/factories';
import { K, loadConfig, setConfig, resetConfig } from './config';

const pg = intPg(2);
const email = `org-delete-agent-${crypto.randomUUID()}@example.com`;
const password = 'correct horse battery staple';

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let orgWithBilling = '';   // the signup personal org — has a trial-credit ledger row
let orgNoBilling = '';     // created via /organization/create — no financial rows at all
let orgForeign = '';       // a real org our test user is NOT a member of — a genuine denial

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
    headers: {
      origin: base,
      'content-type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
}

// The exact exclusion predicate billingNotify.ts / autoTopup.ts / api/admin.ts
// already gate new work on. If this ever drifts from those files the assertion
// below is testing the wrong thing, not proving a live behaviour — that's the
// point: it is copied, not paraphrased.
async function isLive(orgId: string): Promise<boolean> {
  const [row] = await pg`
    SELECT NOT EXISTS (SELECT 1 FROM org_tombstones t WHERE t.org_id = o.id) AS live
      FROM bauth_organization o WHERE o.id = ${orgId}`;
  return row?.live === true;
}

let cookie = '';

beforeAll(async () => {
  if (!DB_READY) return;
  // The trial ships OFF ($0; users pay, promo codes give credit). This file
  // proves the grant itself, which an operator can switch on.
  await loadConfig();
  await setConfig(K.TRIAL_CREDIT_USD, 10, 'auth.orgdelete.int.test.ts');
  const late = lateServer();
  const port = late.port;
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'orgdelete_integration_secret_that_is_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  const { auth } = await import('./auth/index');
  server = late.serve((req) => auth.handler(req));

  const signup = await request('/sign-up/email', {
    method: 'POST',
    body: JSON.stringify({ email, password, name: 'Org Delete Agent' }),
  });
  if (signup.status !== 200) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  cookie = cookieHeader(signup.headers);

  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  userId = u.id;
  const [m] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  orgWithBilling = m.organization_id;
  // The trial waits for a verified mailbox (auth.signuptrial.int.test.ts).
  // Follow the emailed link so this org gets its billing rows.
  const token = await createEmailVerificationToken(process.env.PT_BAUTH_SECRET!, email);
  const verified = await request(`/verify-email?token=${token}&callbackURL=/dashboard`);
  if (verified.status !== 302) throw new Error(`verify failed: ${verified.status} ${await verified.text()}`);
  for (let i = 0; i < 60; i++) {
    const [row] = await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${orgWithBilling}`;
    if (row.n > 0) break;
    await Bun.sleep(50);
  }

  const create = await request('/organization/create', {
    method: 'POST',
    headers: { cookie },
    body: JSON.stringify({ name: 'Second Org', slug: `second-org-${crypto.randomUUID().slice(0, 8)}` }),
  });
  if (create.status !== 200) throw new Error(`org create failed: ${create.status} ${await create.text()}`);
  orgNoBilling = ((await create.json()) as any).id;

  orgForeign = await makeOrg(pg);
});

afterAll(async () => {
  await resetConfig(K.TRIAL_CREDIT_USD, 'auth.orgdelete.int.test.ts').catch(() => {});
  server?.stop(true);
  if (DB_READY) {
    await pg`DELETE FROM audit_events WHERE org_id IN (${orgWithBilling}, ${orgNoBilling}, ${orgForeign})`;
    await pg`DELETE FROM browser_credentials WHERE org_id IN (${orgWithBilling}, ${orgNoBilling}, ${orgForeign})`;
    await pg`DELETE FROM browsers WHERE org_id IN (${orgWithBilling}, ${orgNoBilling}, ${orgForeign})`;
    for (const org of [orgWithBilling, orgNoBilling, orgForeign]) {
      if (org) await cleanupOrg(pg, org);
    }
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
  }
  await pg.end();
});

describe('POST /organization/delete soft-deletes instead of hard-deleting', () => {
  dbTest('preconditions: the signup org has real billing rows, the second org has none', async () => {
    const [ledger] = await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${orgWithBilling}`;
    const [acct] = await pg`SELECT count(*)::int AS n FROM credit_accounts WHERE org_id = ${orgWithBilling}`;
    expect(ledger.n).toBeGreaterThan(0);      // the signup trial grant
    expect(acct.n).toBe(1);

    const [ledger2] = await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${orgNoBilling}`;
    const [acct2] = await pg`SELECT count(*)::int AS n FROM credit_accounts WHERE org_id = ${orgNoBilling}`;
    expect(ledger2.n).toBe(0);
    expect(acct2.n).toBe(0);

    expect(await isLive(orgWithBilling)).toBe(true);
    expect(await isLive(orgNoBilling)).toBe(true);
  });

  dbTest('deleting the org WITH billing rows: no raw FK error, 200 + archived, tombstone written, row survives', async () => {
    const res = await request('/organization/delete', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ organizationId: orgWithBilling }),
    });
    const body = await res.json() as any;
    // The whole point: hitting this endpoint on a billing-bearing org used to
    // 23503 (a raw Postgres FK violation surfaced as a 500). It must not.
    expect(res.status).toBe(200);
    expect(body.archived).toBe(true);
    expect(body.deleted).toBe(false);
    expect(body.organizationId).toBe(orgWithBilling);

    const [tomb] = await pg`SELECT * FROM org_tombstones WHERE org_id = ${orgWithBilling}`;
    expect(tomb).toBeTruthy();
    expect(tomb.deleted_by).toBe(userId);
    expect(tomb.reason).toBe('organization.delete');

    // The org row must survive — org_tombstones.org_id itself REFERENCES
    // bauth_organization.id, and so does every financial table.
    const [org] = await pg`SELECT id FROM bauth_organization WHERE id = ${orgWithBilling}`;
    expect(org).toBeTruthy();
    const [ledger] = await pg`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${orgWithBilling}`;
    expect(ledger.n).toBeGreaterThan(0);      // the trial-credit history is intact, not wiped

    expect(await isLive(orgWithBilling)).toBe(false);
  });

  dbTest('deleting the org with NO billing rows behaves the same way — deterministic regardless of billing history', async () => {
    // Its browser credentials (sealed logins to other sites) are erased with it and detached from
    // its browsers; another org's are untouched.
    const sealed = pg.json({ v: 2, n: 'bm9uY2U=', c: 'Y2lwaGVy' });
    await pg`INSERT INTO browser_credentials (id, org_id, name, origins, secret_enc)
             VALUES (${`bcr_del_${orgNoBilling}`.slice(0, 40)}, ${orgNoBilling}, 'shop', ${pg.json(['https://shop.example.com'])}, ${sealed}),
                    (${`bcr_keep_${orgForeign}`.slice(0, 40)}, ${orgForeign}, 'shop', ${pg.json(['https://shop.example.com'])}, ${sealed})`;
    await pg`INSERT INTO browsers (id, org_id, credential_ids) VALUES (${`brw_del_${orgNoBilling}`.slice(0, 40)}, ${orgNoBilling}, ${pg.json([`bcr_del_${orgNoBilling}`.slice(0, 40)])})`;
    const res = await request('/organization/delete', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ organizationId: orgNoBilling }),
    });
    const body = await res.json() as any;
    expect(res.status).toBe(200);
    expect(body.archived).toBe(true);
    expect(body.deleted).toBe(false);

    const [tomb] = await pg`SELECT * FROM org_tombstones WHERE org_id = ${orgNoBilling}`;
    expect(tomb).toBeTruthy();
    const [org] = await pg`SELECT id FROM bauth_organization WHERE id = ${orgNoBilling}`;
    expect(org).toBeTruthy();               // still not hard-deleted, even with zero financial rows
    expect(await isLive(orgNoBilling)).toBe(false);
    const creds = await pg`SELECT org_id FROM browser_credentials WHERE org_id IN (${orgNoBilling}, ${orgForeign})` as any[];
    expect(creds.map((r) => r.org_id)).toEqual([orgForeign]);
    const [b] = await pg`SELECT credential_ids FROM browsers WHERE org_id = ${orgNoBilling}` as any[];
    expect(b.credential_ids).toBeNull();
  });

  dbTest('calling delete again on an already-archived org is idempotent — one tombstone row, still a clean 200', async () => {
    const res = await request('/organization/delete', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ organizationId: orgWithBilling }),
    });
    expect(res.status).toBe(200);
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM org_tombstones WHERE org_id = ${orgWithBilling}`;
    expect(n).toBe(1);                      // upsert, not a duplicate-key error or a second row
  });

  dbTest('the audit trail records the archive as ok, distinct from a real denial', async () => {
    const [soft] = await pg`
      SELECT * FROM audit_events
       WHERE org_id = ${orgWithBilling} AND action = 'org.soft_delete'
       ORDER BY created_at DESC LIMIT 1`;
    expect(soft).toBeTruthy();
    expect(soft.status).toBe('ok');
    expect(soft.resource_id).toBe(orgWithBilling);

    // A genuine refusal — deleting a REAL org this session is not a member of
    // — must NOT be misfiled as an archive. (A nonexistent orgId isn't a good
    // probe for this: audit_events.org_id is itself a real FK, so an emit
    // against a made-up id fails to write at all — this uses a real row.)
    const denyRes = await request('/organization/delete', {
      method: 'POST',
      headers: { cookie },
      body: JSON.stringify({ organizationId: orgForeign }),
    });
    expect(denyRes.status).not.toBe(200);
    const [denied] = await pg`
      SELECT * FROM audit_events
       WHERE action = 'org.delete' AND resource_id = ${orgForeign}
       ORDER BY created_at DESC LIMIT 1`;
    expect(denied).toBeTruthy();
    expect(denied.status).toBe('denied');
    expect(await isLive(orgForeign)).toBe(true);   // untouched — no tombstone was written
  });
});
