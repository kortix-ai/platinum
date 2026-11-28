// A session cookie planted beside the visitor's own never signs a request.
//
// Two real better-auth sessions (a victim and an attacker who signed up). The
// attacker's page on a sandbox preview host plants its own session cookie for
// .platinum.dev at a longer path; the browser then sends it FIRST, beside the
// victim's, and better-call's parser keeps the first: before this fix
// authenticateRequest resolved the VICTIM's dashboard request to the ATTACKER
// (auth/plantedSessionCookie.ts). Now a repeated session cookie name is a
// signed-out request, and the victim's lone cookie still works.
// Run: DATABASE_URL=... bun test src/auth/plantedSessionCookie.int.test.ts
import { afterAll, beforeAll, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from '../test/integration';
import { lateServer } from '../test/lateServer';

const pg = intPg(2);
const victimEmail = `planted-victim-${crypto.randomUUID()}@example.com`;
const attackerEmail = `planted-attacker-${crypto.randomUUID()}@example.com`;
const password = 'correct horse battery staple';

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let auth: any;
let authenticateRequest: typeof import('../auth')['authenticateRequest'];

const pairs = (headers: Headers): string[] =>
  ((headers as any).getSetCookie() as string[]).filter(Boolean).map((v) => v.split(';', 1)[0]!).filter((p) => !p.endsWith('='));

async function signUp(email: string): Promise<string[]> {
  const r = await fetch(`${base}/api/auth/sign-up/email`, {
    method: 'POST', redirect: 'manual',
    headers: { origin: base, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'Planted Cookie Test' }),
  });
  expect(r.status).toBe(200);
  const p = pairs(r.headers);
  expect(p.some((x) => x.startsWith('pt.session_token='))).toBe(true);
  return p;
}

const asRequest = (cookie: string) => new Request(`${base}/v1/secrets`, { headers: { cookie } });

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  base = `http://127.0.0.1:${late.port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'planted_cookie_integration_secret_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  ({ auth } = await import('./index'));
  ({ authenticateRequest } = await import('../auth'));
  server = late.serve((req) => auth.handler(req));
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const email of [victimEmail, attackerEmail]) await pg`DELETE FROM bauth_user WHERE email = ${email}`;
  }
  await pg.end();
});

dbTest('a planted session cookie beside the victim\'s is signed out; each alone is its own user', async () => {
  const victim = await signUp(victimEmail);
  const attacker = await signUp(attackerEmail);
  const [vUser] = await pg`SELECT id FROM bauth_user WHERE email = ${victimEmail}`;
  const [aUser] = await pg`SELECT id FROM bauth_user WHERE email = ${attackerEmail}`;

  // Each session alone authenticates as its own user.
  expect((await authenticateRequest(undefined, undefined, asRequest(victim.join('; '))))?.userId).toBe(vUser!.id);
  expect((await authenticateRequest(undefined, undefined, asRequest(attacker.join('; '))))?.userId).toBe(aUser!.id);

  // The browser's order for a planted longer-path cookie: the attacker's first.
  const planted = [...attacker, ...victim].join('; ');
  expect(await authenticateRequest(undefined, undefined, asRequest(planted))).toBeNull();
  // Only the token planted (no cache cookie) is the same.
  const tokenOnly = [...attacker.filter((p) => p.startsWith('pt.session_token=')), ...victim].join('; ');
  expect(await authenticateRequest(undefined, undefined, asRequest(tokenOnly))).toBeNull();
});
