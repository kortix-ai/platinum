// An impersonation session authenticates /v1 for at most an hour, however it
// is presented, and never mints an API key.
//
// better-auth's admin plugin caps an impersonation at one hour through the
// dont_remember COOKIE. impersonate-user also returns the token (body and
// set-auth-token), and presented as a bearer getSession slid it forward to the
// normal 30 days. Review 2026-11-16.
// Run: DATABASE_URL=... bun test src/auth/impersonation.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { Hono } from 'hono';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { lateServer } from '../test/lateServer';

const pg = intPg(2);
const emails: string[] = [];
let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let auth: any;
let authenticateRequest: typeof import('../auth')['authenticateRequest'];
let IMPERSONATION_MAX_MS = 0;

async function signUp(): Promise<{ cookie: string; userId: string }> {
  const email = `impersonation-${crypto.randomUUID()}@example.com`;
  emails.push(email);
  const r = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST', redirect: 'manual', headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct horse battery staple', name: 'Impersonation Test' }),
  });
  expect(r.status).toBe(200);
  const cookie = ((r.headers as any).getSetCookie() as string[]).map((v) => v.split(';', 1)[0]).filter((p) => !p.endsWith('=')).join('; ');
  const [u] = await pg`SELECT id FROM bauth_user WHERE email = ${email}`;
  return { cookie, userId: u!.id };
}
const req = (cookie: string) => new Request(`${base}/v1/me`, { headers: { cookie } });

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  base = `http://127.0.0.1:${late.port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'test-only-'.padEnd(48, 'x');
  process.env.PT_SIGNUP_MODE = 'open';
  ({ auth } = await import('./index'));
  ({ authenticateRequest, IMPERSONATION_MAX_MS } = await import('../auth'));
  server = late.serve((r) => auth.handler(r));
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) for (const email of emails) await pg`DELETE FROM bauth_user WHERE email = ${email}`;
  await pg.end();
});

dbTest('an impersonation session older than an hour no longer authenticates; a fresh one does, marked', async () => {
  expect(IMPERSONATION_MAX_MS).toBe(60 * 60 * 1000);
  const admin = await signUp();
  const fresh = await signUp();
  await pg`UPDATE bauth_session SET impersonated_by = ${admin.userId} WHERE user_id = ${fresh.userId}`;
  const a = await authenticateRequest(undefined, undefined, req(fresh.cookie));
  expect(a?.userId).toBe(fresh.userId);
  expect(a?.impersonatedBy).toBe(admin.userId);

  const old = await signUp();
  await pg`UPDATE bauth_session SET impersonated_by = ${admin.userId}, created_at = now() - interval '61 minutes',
             expires_at = now() + interval '29 days' WHERE user_id = ${old.userId}`;
  expect(await authenticateRequest(undefined, undefined, req(old.cookie))).toBeNull();

  // The same age without impersonation is an ordinary session.
  const plain = await signUp();
  await pg`UPDATE bauth_session SET created_at = now() - interval '2 days' WHERE user_id = ${plain.userId}`;
  expect((await authenticateRequest(undefined, undefined, req(plain.cookie)))?.userId).toBe(plain.userId);
});

dbTest('an impersonation session cannot mint an API key', async () => {
  const { authRoute } = await import('../api/auth');
  const app = new Hono<any>();
  app.use('*', async (c: any, next: any) => { c.set('auth', { orgId: 'org_x', role: 'org', userId: 'user_x', apiKeyId: null, impersonatedBy: 'user_admin' }); await next(); });
  app.route('/v1/auth', authRoute);
  const r = await app.request('/v1/auth/api-keys', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'k' }) });
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).code).toBe('impersonated_session');
});
