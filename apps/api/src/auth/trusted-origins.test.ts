// Which browsers may receive a Platinum session cookie.
//
// Reported 2026-08-01: clicking "Continue with Google" on a PREVIEW deployment
// returned `Invalid origin`. TRUSTED_ORIGINS listed only platinum.dev,
// api.platinum.dev and localhost, so a preview on any other host was refused
// before the OAuth round-trip started.
//
// These assertions run Better Auth's OWN matcher, not a reimplementation of it.
// The wildcard behaviour is a property of the library version we ship (1.6.24
// matches a pattern containing '*' via wildcardMatch); testing our own copy of
// the rule would prove nothing about what the running server accepts.
//
// The negative cases carry the weight. This list decides who can be handed a
// session, so the failure that matters is not "a preview is refused" — it is
// "some other site is allowed".
//
// M4 (2026-10-22): `https://*.platinum.dev` also matched every SANDBOX preview
// (`<port>-<id>.<region>.sbx.platinum.dev`, `<slug>.apps.sbx…`), which serve
// tenant code and are same-site with the API. trustedOrigins is now a
// per-request function (sandboxOrigins.ts), so `trusted()` below asks it the
// way better-auth does — for a request made BY a page on that origin — and the
// last two describe blocks drive the real auth.handler.

import { test, expect, describe, beforeAll } from 'bun:test';
// Not an exported subpath, so this reaches the shipped file directly. That is
// deliberate: the point is to assert against the matcher the RUNNING SERVER
// uses, and a hand-rolled copy of the rule would prove nothing.
// @ts-expect-error — no .d.ts for this internal path; the runtime export is
// what we are asserting against.
import { matchesOriginPattern } from '../../node_modules/better-auth/dist/auth/trusted-origins.mjs';

// What the hosted lanes set in apps/api/.env.{dev,staging,prod}.
process.env.PT_AUTH_TRUSTED_ORIGINS = 'https://platinum.dev,https://api.platinum.dev,https://*.platinum.dev';
const { auth, TRUSTED_ORIGINS } = await import('./index');

// The trustedOrigins the server was configured with, evaluated for a POST from
// a page on `url` — exactly the list better-auth's validateOrigin matches the
// request's Origin against.
async function trusted(url: string): Promise<boolean> {
  const configured = auth.options.trustedOrigins as string[] | ((r?: Request) => string[] | Promise<string[]>);
  const fromPage = new Request('http://localhost:3000/api/auth/sign-in/social', { method: 'POST', headers: { origin: url } });
  const list = typeof configured === 'function' ? await configured(fromPage) : configured ?? [];
  return list.some((p) => matchesOriginPattern(url, p));
}

describe('previews', () => {
  test('THE REPORTED CASE: a platinum.dev preview subdomain is trusted', async () => {
    expect(await trusted('https://preview-abc123.platinum.dev')).toBe(true);
    expect(await trusted('https://platinum-git-some-branch.platinum.dev')).toBe(true);
  });

  test('the apex and the api host still work', async () => {
    expect(await trusted('https://platinum.dev')).toBe(true);
    expect(await trusted('https://api.platinum.dev')).toBe(true);
  });

  test('every lane\'s dashboard host is trusted', async () => {
    // Prod is served from www (the apex 307s there) and app; Dev from dev and
    // preview; Staging from staging. Each lane's API host too.
    for (const ok of [
      'https://www.platinum.dev', 'https://app.platinum.dev',
      'https://dev.platinum.dev', 'https://preview.platinum.dev', 'https://staging.platinum.dev',
      'https://api-dev.platinum.dev', 'https://api-staging.platinum.dev',
    ]) {
      expect(await trusted(ok), ok).toBe(true);
    }
  });

  test('local dev still works', async () => {
    expect(await trusted('http://localhost:3000')).toBe(true);
    expect(await trusted('http://localhost:5173')).toBe(true);
  });

  test('the static list still carries the platinum.dev wildcard — previews depend on it', () => {
    expect(TRUSTED_ORIGINS).toContain('https://*.platinum.dev');
  });
});

describe('the wildcard must not be a hole', () => {
  test('a lookalike apex is NOT trusted', async () => {
    // The classic mistake is a pattern that also matches an attacker-registered
    // domain ending in the same string.
    for (const bad of [
      'https://platinum.dev.evil.com',
      'https://notplatinum.dev',
      'https://evil-platinum.dev',
      'https://platinum-dev.com',
    ]) {
      expect(await trusted(bad), bad).toBe(false);
    }
  });

  test('the preview HOST is not trusted wholesale', async () => {
    // Trusting the domain a preview happens to live on would trust every app
    // deployed there. Previews are reached via a platinum.dev subdomain.
    for (const bad of [
      'https://platinum-abc.vercel.app',
      'https://anything.vercel.app',
      'https://someone-elses-app.vercel.app',
    ]) {
      expect(await trusted(bad), bad).toBe(false);
    }
  });

  test('plain http against the real domain is not trusted', async () => {
    expect(await trusted('http://platinum.dev')).toBe(false);
    expect(await trusted('http://preview.platinum.dev')).toBe(false);
  });

  test('a deeper subdomain still belongs to us', async () => {
    // *.platinum.dev is ours whatever the depth; this is intentional, not a gap.
    // The one exception is the sandbox preview domains below, which serve
    // tenant code rather than ours.
    expect(await trusted('https://a.b.platinum.dev')).toBe(true);
  });
});

// Every lane's sandbox preview and app hosts, in the shapes they are served:
// with and without the region label, the `.apps.` app route, and the E2B
// service hosts. Each lane's CP must refuse ALL lanes' sandboxes, not only its
// own: the session cookie is Domain=.platinum.dev on every lane, so a Dev
// sandbox is same-site with Production's API too.
const SANDBOX_ORIGINS = ['sbx', 'sbx-dev', 'sbx-staging'].flatMap((d) => [
  `https://8080-01m5jmk94grqppdyjtvs7r78b2.eu-west.${d}.platinum.dev`,
  `https://3000-01m5jmk94grqppdyjtvs7r78b2.us-east.${d}.platinum.dev`,
  `https://8080-01m5jmk94grqppdyjtvs7r78b2.${d}.platinum.dev`,
  `https://myapp.apps.${d}.platinum.dev`,
  `https://8080-01m5jmk94grqppdyjtvs7r78b2.e2b.${d}.platinum.dev`,
  `http://8080-01m5jmk94grqppdyjtvs7r78b2.eu-west.${d}.platinum.dev`,
]).concat([
  'https://8080-01m5jmk94grqppdyjtvs7r78b2.e2b.platinum.dev',
  'https://8080-01M5JMK94GRQPPDYJTVS7R78B2.EU-WEST.SBX.PLATINUM.DEV',
  'https://myapp.apps.platinum.dev',
  'https://myapp.apps-dev.platinum.dev',
]);

describe('M4: a sandbox preview is never a trusted origin', () => {
  test('no lane\'s sandbox preview, app or E2B host is trusted', async () => {
    for (const bad of SANDBOX_ORIGINS) expect(await trusted(bad), bad).toBe(false);
  });

  test('a lookalike of a sandbox label in a Vercel branch name is still a preview, not a sandbox', async () => {
    expect(await trusted('https://platinum-git-sbx-cleanup.platinum.dev')).toBe(true);
    expect(await trusted('https://sbx-notes.vercel.app')).toBe(false);
  });

  test('a self-hosted CP refuses its own configured sandbox domain too', async () => {
    const { trustedOriginsFor } = await import('./sandboxOrigins');
    const env = { PT_SBX_DOMAIN: 'sbx.example.com', PT_E2B_DOMAIN: 'e2b.example.com' } as NodeJS.ProcessEnv;
    const list = ['https://*.example.com'];
    const ok = (o: string) => trustedOriginsFor(new Request('http://x/', { headers: { origin: o } }), list, env)
      .some((p) => matchesOriginPattern(o, p));
    expect(ok('https://dashboard.example.com')).toBe(true);
    expect(ok('https://8080-abc.eu-west.sbx.example.com')).toBe(false);
    expect(ok('https://myapp.apps.sbx.example.com')).toBe(false);
    // Apps on a domain of their own, beside the previews'.
    const apps = trustedOriginsFor(new Request('https://api.example.com/', { headers: { origin: 'https://myapp.apps.example.com' } }), ['https://*.example.com'], { ...env, PT_APPS_DOMAIN: 'apps.example.com' });
    expect(apps).toEqual([]);
    expect(ok('https://3000-abc.e2b.example.com')).toBe(false);
  });

  test('an explicitly configured sandbox origin is still not trusted', async () => {
    const { trustedOriginsFor } = await import('./sandboxOrigins');
    const list = trustedOriginsFor(undefined, ['https://www.platinum.dev', 'https://8080-x.sbx.platinum.dev', 'https://*.sbx-dev.platinum.dev']);
    expect(list).toEqual(['https://www.platinum.dev']);
  });
});

// End to end through the server's own auth.handler. better-auth turns its
// Origin checks OFF under NODE_ENV=test (create-context: skipOriginCheck =
// isTest()), so these switch them back on to see what production enforces.
// The endpoints are chosen so no database is touched: sign-in/social with an
// unknown provider answers 404 PROVIDER_NOT_FOUND once the origin checks pass,
// and every refusal here happens before a handler runs.
describe('M4 end to end: what auth.handler answers a sandbox page', () => {
  beforeAll(async () => { (await auth.$context as { skipOriginCheck: unknown }).skipOriginCheck = false; });

  const post = async (path: string, headers: Record<string, string>, body: unknown) => {
    const res = await auth.handler(new Request(`http://localhost:3000/api/auth${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    }));
    return { status: res.status, code: ((await res.json().catch(() => ({}))) as { code?: string }).code };
  };
  const social = (origin: string, extra: Record<string, unknown> = {}, cookie = 'theirs=1') =>
    post('/sign-in/social', { origin, ...(cookie ? { cookie } : {}) }, { provider: 'nope', callbackURL: '/dashboard', ...extra });

  test('a cookie-carrying POST from any sandbox page is refused as INVALID_ORIGIN', async () => {
    for (const o of SANDBOX_ORIGINS) expect(await social(o), o).toEqual({ status: 403, code: 'INVALID_ORIGIN' });
  });

  test('the same POST from every legitimate origin passes the origin check', async () => {
    for (const o of ['https://platinum.dev', 'https://www.platinum.dev', 'https://app.platinum.dev',
      'https://dev.platinum.dev', 'https://preview.platinum.dev', 'https://staging.platinum.dev',
      'https://platinum-git-some-branch.platinum.dev', 'https://preview-abc123.platinum.dev',
      'https://a.b.platinum.dev', 'http://localhost:5173']) {
      expect(await social(o), o).toEqual({ status: 404, code: 'PROVIDER_NOT_FOUND' });
    }
  });

  test('login CSRF: sign-up from a sandbox page is refused even with no cookie', async () => {
    // sign-in/email and sign-up/email check Origin without a cookie (better-auth
    // formCsrfMiddleware), because their answer SETS one.
    for (const o of SANDBOX_ORIGINS) {
      expect(await post('/sign-up/email', { origin: o }, { email: 'x@example.com', password: 'correct-horse', name: 'x' }), o)
        .toEqual({ status: 403, code: 'INVALID_ORIGIN' });
    }
  });

  test('a cookie-less request from a sandbox page is not origin-checked, as before', async () => {
    // e.g. a public OAuth client (PKCE) running in a sandbox. No ambient
    // credential rides along, so better-auth never consults the list.
    expect(await social(SANDBOX_ORIGINS[0]!, {}, '')).toEqual({ status: 404, code: 'PROVIDER_NOT_FOUND' });
  });

  test('a sandbox preview is never a callback target, whoever asks', async () => {
    const sbx = 'https://8080-01m5jmk94grqppdyjtvs7r78b2.eu-west.sbx.platinum.dev/after';
    expect(await social('https://www.platinum.dev', { callbackURL: sbx })).toEqual({ status: 403, code: 'INVALID_CALLBACK_URL' });
    expect(await social('https://www.platinum.dev', { errorCallbackURL: sbx })).toEqual({ status: 403, code: 'INVALID_ERROR_CALLBACK_URL' });
    expect(await social('https://www.platinum.dev', { newUserCallbackURL: 'https://myapp.apps.sbx-dev.platinum.dev/' }))
      .toEqual({ status: 403, code: 'INVALID_NEW_USER_CALLBACK_URL' });
    const res = await auth.handler(new Request(`http://localhost:3000/api/auth/verify-email?token=x&callbackURL=${encodeURIComponent(sbx)}`));
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe('INVALID_CALLBACK_URL');
  });

  test('a platinum.dev callback is still accepted', async () => {
    expect(await social('https://www.platinum.dev', { callbackURL: 'https://dev.platinum.dev/dashboard' }))
      .toEqual({ status: 404, code: 'PROVIDER_NOT_FOUND' });
  });
});
