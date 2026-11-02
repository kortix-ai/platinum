// Deleting an account revokes its API keys. Real better-auth handler, real
// Postgres, POST /delete-user as the dashboard's DangerZone sends it.
//
// api_keys.user_id is ON DELETE SET NULL, and a key with no user skips the
// membership check in auth.ts, so a deleted user's keys used to keep working as
// ownerless org keys. beforeDelete now revokes them and records the cache
// invalidations in the same transaction.
//
// Run: `bun test src/auth.deleteuserkeys.int.test.ts`
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { cleanupOrg } from './test/factories';

const pg = intPg(2);
const tag = crypto.randomUUID().slice(0, 8);
const email = `leaver-${tag}@example.com`;
const password = 'correct horse battery staple';
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let userId = '';
let orgId = '';
let cookie = '';
const prefix = `ptk_${tag}`;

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
  process.env.PT_BAUTH_SECRET = 'deleteuserkeys-test-'.padEnd(64, 'x');   // test-only, never a credential
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.PT_SIGNUP_DOMAIN_ALLOWLIST = '';
  const { auth } = await import('./auth/index');
  server = Bun.serve({ port, fetch: (r) => auth.handler(r) });
  const signup = await req('/sign-up/email', { email, password, name: 'Leaver' });
  if (signup.status !== 200) throw new Error(`signup failed: ${signup.status} ${await signup.text()}`);
  cookie = ((signup.headers as any).getSetCookie?.() as string[]).map((v) => v.split(';', 1)[0]).join('; ');
  [{ id: userId }] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  [{ organization_id: orgId }] = await pg`SELECT organization_id FROM bauth_member WHERE user_id = ${userId} LIMIT 1`;
  await pg`INSERT INTO api_keys (id, org_id, user_id, prefix, hash, scopes, name, created_at)
           VALUES (${`key_${tag}`}, ${orgId}, ${userId}, ${prefix}, 'x', '["*"]'::jsonb, 'leaver key', now())`;
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    await pg`DELETE FROM auth_invalidations WHERE cache_key LIKE ${'%' + prefix + '%'}`;
    await pg`DELETE FROM api_keys WHERE id = ${`key_${tag}`}`;
    await pg`DELETE FROM audit_events WHERE org_id = ${orgId}`;
    await pg`DELETE FROM bauth_session WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_account WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_member WHERE user_id = ${userId}`;
    await pg`DELETE FROM bauth_user WHERE id = ${userId}`;
    if (orgId) await cleanupOrg(pg, orgId);
  }
  await pg.end();
});

describe('POST /delete-user revokes the account\'s API keys', () => {
  dbTest('precondition: the key is live and attributed to the user', async () => {
    const [k] = await pg`SELECT user_id, revoked_at FROM api_keys WHERE id = ${`key_${tag}`}`;
    expect(k.user_id).toBe(userId);
    expect(k.revoked_at).toBeNull();
  });

  dbTest('deleting the account revokes the key and drops it from every cache', async () => {
    const r = await req('/delete-user', { password }, { cookie });
    expect(r.status).toBe(200);
    expect((await pg`SELECT 1 FROM bauth_user WHERE id = ${userId}`).length).toBe(0);
    const [k] = await pg`SELECT user_id, revoked_at FROM api_keys WHERE id = ${`key_${tag}`}`;
    expect(k.revoked_at).not.toBeNull();                    // revoked, not just orphaned
    const inv = await pg`SELECT 1 FROM auth_invalidations WHERE cache_key LIKE ${'%' + prefix + '%'}`;
    expect(inv.length).toBeGreaterThan(0);
  });
});
