// A real better-auth instance (memory store, organization plugin, the 30 s
// cookie cache Platinum runs) and a cookie-cache payload re-signed with the
// secret, the way anyone holding PT_BAUTH_SECRET could. Each rig is built
// with and without cookieCacheGuard so the test shows the hole, not only the
// fix: unguarded, a forged user id lists the victim's organizations.
import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { organization } from 'better-auth/plugins';
import { cookieCacheGuard, withoutCookieCache } from './cookieCacheGuard';

const SECRET = 'not-a-credential-'.repeat(3).padEnd(48, '0');
const BASE = 'http://localhost:3161';
const TOKEN = 'better-auth.session_token';
const DATA = 'better-auth.session_data';

function rig(guarded: boolean) {
  const store: Record<string, unknown[]> = {
    user: [], session: [], account: [], verification: [], organization: [], member: [], invitation: [],
  };
  const auth = betterAuth({
    secret: SECRET,
    baseURL: BASE,
    database: memoryAdapter(store as never),
    emailAndPassword: { enabled: true },
    session: { cookieCache: { enabled: true, maxAge: 30 } },
    plugins: guarded ? [organization(), cookieCacheGuard()] : [organization()],
  });
  return { auth, store };
}
type Rig = ReturnType<typeof rig>;

const jarOf = (res: Response) => Object.fromEntries(res.headers.getSetCookie()
  .map((c) => c.split(';')[0])
  .filter((kv) => kv.includes('=') && kv.slice(kv.indexOf('=') + 1) !== '')
  .map((kv) => [kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]));
const cookieOf = (jar: Record<string, string>) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

/** Signs up, then asks get-session once so the jar also holds the cookie cache. */
async function signUp({ auth }: Rig, email: string) {
  const res = await auth.api.signUpEmail({
    body: { email, password: 'correct-horse-battery-staple', name: email },
    asResponse: true,
  });
  const userId = ((await res.json()) as { user: { id: string } }).user.id;
  const jar = jarOf(res);
  const again = await auth.handler(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie: cookieOf(jar) } }));
  Object.assign(jar, jarOf(again));
  expect(jar[TOKEN], 'sign-up must set a session token').toBeTruthy();
  expect(jar[DATA], 'the cookie cache must be on, as in Platinum').toBeTruthy();
  return { jar, userId };
}

/** Rewrites a genuine cookie-cache payload and signs it again with the secret. */
function forge(data: string, edit: (s: { session: any; user: any }) => void): string {
  const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  edit(parsed.session);
  const signature = createHmac('sha256', SECRET)
    .update(JSON.stringify({ ...parsed.session, expiresAt: parsed.expiresAt }))
    .digest('base64url');
  return Buffer.from(JSON.stringify({ session: parsed.session, expiresAt: parsed.expiresAt, signature })).toString('base64url');
}

const listOrgs = ({ auth }: Rig, cookie: string, extra: Record<string, string> = {}) =>
  auth.handler(new Request(`${BASE}/api/auth/organization/list`, { headers: { cookie, ...extra } }));

async function victimWithOrg(r: Rig) {
  const victim = await signUp(r, 'victim@guard.test');
  await r.auth.api.createOrganization({
    body: { name: 'Victim Co', slug: 'victim-co' },
    headers: new Headers({ cookie: cookieOf(victim.jar) }),
  });
  return victim;
}

describe('a cookie-cache payload naming another user', () => {
  for (const guarded of [false, true]) {
    test(guarded ? 'guarded: the endpoint acts as the real session user' : 'unguarded: the endpoint acts as the forged user (the hole)', async () => {
      const r = rig(guarded);
      const victim = await victimWithOrg(r);
      const attacker = await signUp(r, 'attacker@guard.test');
      const forged = forge(attacker.jar[DATA], (s) => { s.user.id = victim.userId; s.user.email = 'victim@guard.test'; });
      const res = await listOrgs(r, `${TOKEN}=${attacker.jar[TOKEN]}; ${DATA}=${forged}`);
      expect(res.status).toBe(200);
      const slugs = ((await res.json()) as { slug: string }[]).map((o) => o.slug);
      expect(slugs).toEqual(guarded ? [] : ['victim-co']);
    });
  }
});

describe('the guard leaves real sessions alone', () => {
  test('a genuine cookie (token + cache) still lists its own organizations', async () => {
    const r = rig(true);
    const victim = await victimWithOrg(r);
    const res = await listOrgs(r, cookieOf(victim.jar));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { slug: string }[]).map((o) => o.slug)).toEqual(['victim-co']);
  });

  test('a token cookie without a cache cookie is untouched', async () => {
    const r = rig(true);
    const victim = await victimWithOrg(r);
    const res = await listOrgs(r, `${TOKEN}=${victim.jar[TOKEN]}`);
    expect(res.status).toBe(200);
  });
});

describe('a cache for a session the database no longer has', () => {
  for (const guarded of [false, true]) {
    test(guarded ? 'guarded: revocation is immediate, the endpoint sees no session' : 'unguarded: the cache keeps a revoked session working', async () => {
      const r = rig(guarded);
      const victim = await victimWithOrg(r);
      r.store.session.length = 0; // signed out everywhere
      const res = await listOrgs(r, cookieOf(victim.jar));
      expect(res.status).toBe(guarded ? 401 : 200);
    });
  }

  test('guarded, with a bearer header present: refused rather than rewritten', async () => {
    const r = rig(true);
    const victim = await victimWithOrg(r);
    r.store.session.length = 0;
    const res = await listOrgs(r, cookieOf(victim.jar), { authorization: 'Bearer not-a-session' });
    expect(res.status).toBe(401);
  });
});

// authBetterAuthInner (auth.ts) refuses a session whose payload carries no
// token, and compares that token with the bauth_session row. That is only
// safe while better-auth keeps returning session.token from getSession(),
// from the database AND from the cookie cache. If an upgrade stops doing so,
// every dashboard session fails closed; this pins the contract first.
describe('getSession() still returns the session token', () => {
  test('from the cookie cache and from the database', async () => {
    const r = rig(true);
    const u = await signUp(r, 'contract@guard.test');
    const row = r.store.session[0] as { token: string };
    const cached = await r.auth.api.getSession({ headers: new Headers({ cookie: cookieOf(u.jar) }) });
    const fromDb = await r.auth.api.getSession({ headers: new Headers({ cookie: `${TOKEN}=${u.jar[TOKEN]}` }) });
    expect(cached?.session.token).toBe(row.token);
    expect(fromDb?.session.token).toBe(row.token);
  });
});

describe('withoutCookieCache', () => {
  test('drops the cache cookie and its chunks, keeps the rest in order', () => {
    expect(withoutCookieCache(`a=1; ${DATA}=x; ${TOKEN}=t; ${DATA}.0=y; ${DATA}.1=z; b=2`, DATA))
      .toBe(`a=1; ${TOKEN}=t; b=2`);
  });
  test('null when there is nothing to drop', () => {
    expect(withoutCookieCache(`${TOKEN}=t; b=2`, DATA)).toBeNull();
    expect(withoutCookieCache('', DATA)).toBeNull();
    expect(withoutCookieCache(undefined, DATA)).toBeNull();
  });
  test('a cookie whose name only starts with the cache name is kept', () => {
    expect(withoutCookieCache(`${DATA}x=1; ${DATA}=2`, DATA)).toBe(`${DATA}x=1`);
  });
});
