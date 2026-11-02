// Anonymous OAuth dynamic client registration, end to end through better-auth.
//
// Registration stays open so an agent can self-register a public client (PKCE
// S256 + explicit consent gate every grant). What this file proves is the three
// things around it that were missing on main:
//
//  1. It is rate limited — per client IP and under a process-wide ceiling. On
//     main nothing limited it: the plugin's own 5/60s rule rides better-auth's
//     limiter, which only runs with NODE_ENV=production, and nothing in this
//     repo sets NODE_ENV. auth.md nevertheless told agents "Anonymous
//     registration is rate limited".
//  2. A redirect URI whose host is a wildcard is refused. Everything else on the
//     list (javascript:/data:/vbscript:, fragments, plain http off loopback) was
//     already refused by better-auth's SafeUrlSchema; those cases are pinned here
//     so an upgrade that loosens them goes red.
//  3. The consent page names the exact host the authorization code is sent to,
//     taken from the provider-SIGNED query, and that host is where the code
//     really lands.
//
// Requests go straight to auth.handler, the same handler server.ts mounts at
// /api/auth/*, so the limit is proven where every route into it converges.
// x-pt-peer-ip is set by hand: server.ts stamps it from the TCP peer in prod.

import { afterAll, afterEach, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';

const pg = intPg(2);
const email = `oauth-hardening-${crypto.randomUUID()}@example.com`;
const password = 'correct horse battery staple';
const loopbackRedirect = 'http://127.0.0.1:8765/callback';
const createdClients: string[] = [];

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let auth: any;
let resetBuckets: () => void = () => {};

// The limiter's knobs are read per call (the rateLimit.ts contract), so each
// test sets the numbers it is about. Refusals are braked (~250 ms) in prod;
// that is response timing, proven in sheddingBrake.lanes.test.ts, and here it
// would only slow the burst down.
const KNOBS = [
  'PT_OAUTH_REGISTER_IP_BURST', 'PT_OAUTH_REGISTER_IP_PER_HOUR',
  'PT_OAUTH_REGISTER_GLOBAL_BURST', 'PT_OAUTH_REGISTER_GLOBAL_PER_HOUR',
] as const;
process.env.PT_SHED_DELAY_MS = '0';

afterEach(() => {
  for (const k of KNOBS) delete process.env[k];
  resetBuckets();
});

let ipSeq = 0;
const freshIp = () => `198.51.100.${++ipSeq}`;

async function register(ip: string, body: Record<string, unknown> = {}) {
  const res = await fetch(`${base}/api/auth/oauth2/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-pt-peer-ip': ip, origin: base },
    body: JSON.stringify({
      client_name: 'Hardening agent',
      redirect_uris: [loopbackRedirect],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      scope: 'openid profile sandboxes:read',
      ...body,
    }),
  });
  const text = await res.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  if (res.status === 200 && json?.client_id) createdClients.push(json.client_id);
  return { status: res.status, headers: res.headers, json, text };
}

function cookieHeader(headers: Headers): string {
  const values = typeof (headers as any).getSetCookie === 'function'
    ? (headers as any).getSetCookie() as string[]
    : [headers.get('set-cookie') ?? ''];
  return values.filter(Boolean).map((value) => value.split(';', 1)[0]).join('; ');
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
  process.env.PT_BAUTH_SECRET = 'oauth_integration_secret_that_is_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  ({ auth } = await import('./auth/index'));
  ({ __resetBucketsForTest: resetBuckets } = await import('./rateLimit'));
  server = Bun.serve({ port, fetch: (req) => auth.handler(req) });
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const clientId of createdClients) {
      await pg`DELETE FROM bauth_oauth_client WHERE client_id = ${clientId}`;
    }
    await pg`DELETE FROM bauth_user WHERE email = ${email}`;
  }
  await pg.end();
});

describe('anonymous registration is rate limited', () => {
  dbTest('a burst from one IP is refused with 429 + Retry-After, and a normal registration still works', async () => {
    process.env.PT_OAUTH_REGISTER_IP_BURST = '3';
    const flooder = freshIp();
    for (let i = 0; i < 3; i++) {
      const ok = await register(flooder);
      expect(ok.status, `registration ${i + 1} of the burst`).toBe(200);
      expect(ok.json.client_id).toBeString();
      expect(ok.json.client_secret).toBeUndefined();
    }
    const refused = await register(flooder);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(refused.json?.error).toBe('rate_limited');
    // Refused BEFORE the endpoint ran: no row for it.
    const [{ n }] = await pg`SELECT count(*)::int AS n FROM bauth_oauth_client WHERE client_id = ANY(${createdClients})`;
    expect(n).toBe(createdClients.length);

    // Another agent, elsewhere, is not collateral damage.
    const normal = await register(freshIp(), { client_name: 'Unrelated agent' });
    expect(normal.status).toBe(200);
    expect(normal.json.client_id).toBeString();
  });

  dbTest('a flood that rotates its IP still hits the process-wide ceiling', async () => {
    // Behind our proxy the per-IP key is the client-supplied XFF[0]
    // (rateLimitIp), so a flooder can make every request a "new IP". The
    // ceiling is what bounds how many rows that writes.
    process.env.PT_OAUTH_REGISTER_GLOBAL_BURST = '4';
    for (let i = 0; i < 4; i++) expect((await register(freshIp())).status).toBe(200);
    const refused = await register(freshIp());
    expect(refused.status).toBe(429);
    expect(refused.json?.error).toBe('rate_limited');
  });

  dbTest('a single-IP flood is stopped at its own bucket and cannot spend the shared ceiling', async () => {
    // Every legitimate agent in the world shares the ceiling, so one
    // non-rotating flooder must not be able to drain it.
    process.env.PT_OAUTH_REGISTER_IP_BURST = '2';
    process.env.PT_OAUTH_REGISTER_GLOBAL_BURST = '4';
    const flooder = freshIp();
    for (let i = 0; i < 2; i++) expect((await register(flooder)).status).toBe(200);
    for (let i = 0; i < 20; i++) expect((await register(flooder)).status).toBe(429);
    // 2 global tokens spent by the flooder; 2 remain for everybody else.
    expect((await register(freshIp())).status).toBe(200);
    expect((await register(freshIp())).status).toBe(200);
  });
});

describe('redirect URIs at registration', () => {
  // Refused on main already, by better-auth's SafeUrlSchema. Pinned.
  const alreadyRefused: Array<[string, string]> = [
    ['javascript: scheme', 'javascript:alert(document.cookie)'],
    ['javascript: scheme, mixed case', 'JavaScript:alert(1)//'],
    ['data: scheme', 'data:text/html,<script>alert(1)</script>'],
    ['vbscript: scheme', 'vbscript:msgbox(1)'],
    ['a fragment', 'https://agent.example.com/callback#frag'],
    ['an empty fragment', 'https://agent.example.com/callback#'],
    ['plain http off loopback', 'http://agent.example.com/callback'],
    ['plain http to a private address', 'http://10.0.0.5/callback'],
    ['plain http to a name that merely starts with localhost', 'http://localhost.evil.example/callback'],
  ];
  for (const [label, uri] of alreadyRefused) {
    dbTest(`refuses ${label}`, async () => {
      const res = await register(freshIp(), { redirect_uris: [uri] });
      expect(res.status, res.text).toBe(400);
    });
  }

  // Missing on main: better-auth matches redirect URIs by exact string, so a
  // wildcard host can never match a real request, but it was STORED and would
  // be the host a consent page shows. No legitimate client registers one.
  const wildcards: Array<[string, string]> = [
    ['a wildcard subdomain', 'https://*.agent.example.com/callback'],
    ['a bare wildcard host', 'https://*/callback'],
    ['a percent-encoded wildcard', 'https://%2A.agent.example.com/callback'],
  ];
  for (const [label, uri] of wildcards) {
    dbTest(`refuses ${label}`, async () => {
      const res = await register(freshIp(), { redirect_uris: [uri] });
      expect(res.status, res.text).toBe(400);
      expect(res.json?.error).toBe('invalid_redirect_uri');
    });
  }

  dbTest('refuses a wildcard hidden behind a valid first redirect URI', async () => {
    const res = await register(freshIp(), {
      redirect_uris: ['https://agent.example.com/callback', 'https://*.agent.example.com/callback'],
    });
    expect(res.status).toBe(400);
  });

  dbTest('refuses a wildcard host in post_logout_redirect_uris', async () => {
    const res = await register(freshIp(), { post_logout_redirect_uris: ['https://*.agent.example.com/bye'] });
    expect(res.status).toBe(400);
  });

  // What agents actually register must keep working.
  const accepted: Array<[string, string]> = [
    ['https', 'https://agent.example.com/oauth/callback'],
    ['loopback IPv4 http (RFC 8252 §7.3)', 'http://127.0.0.1:8765/callback'],
    ['loopback IPv6 http', 'http://[::1]:8765/callback'],
    ['localhost http', 'http://localhost:33418/callback'],
    ['a private-use scheme for a native app (RFC 8252 §7.1)', 'cursor://anysphere.cursor-retrieval/oauth/callback'],
    ['a reverse-domain private-use scheme', 'com.example.agent:/oauth2redirect'],
  ];
  for (const [label, uri] of accepted) {
    dbTest(`accepts ${label}`, async () => {
      const res = await register(freshIp(), { redirect_uris: [uri] });
      expect(res.status, res.text).toBe(200);
      expect(res.json.redirect_uris).toEqual([uri]);
    });
  }
});

describe('the consent page shows where the code goes', () => {
  dbTest('the host on the page is the signed redirect_uri, and the code lands there', async () => {
    const { oauthConsentRequest, renderOAuthConsentHtml } = await import('./oauth');
    const registration = await register(freshIp(), {
      client_name: 'Platinum Official CLI',
      scope: 'openid profile offline_access sandboxes:read',
    });
    expect(registration.status).toBe(200);
    const clientId = registration.json.client_id;

    const signup = await fetch(`${base}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ email, password, name: 'OAuth Hardening Owner' }),
    });
    expect(signup.status).toBe(200);
    const cookie = cookieHeader(signup.headers);

    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
      .toString('base64url');
    const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: loopbackRedirect,
      response_type: 'code',
      scope: 'openid profile sandboxes:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: base,
      state: 'hardening-state',
    }).toString();
    const authorization = await fetch(authorize, { headers: { cookie }, redirect: 'manual' });
    expect(authorization.status).toBe(302);
    const consentUrl = new URL(authorization.headers.get('location')!, base);
    expect(consentUrl.pathname).toBe('/oauth/consent');

    // Exactly what GET /oauth/consent (server.ts) does with that URL.
    const request = oauthConsentRequest(consentUrl.searchParams);
    expect(request).not.toBeNull();
    expect(request!.redirectUri).toBe(loopbackRedirect);
    const html = renderOAuthConsentHtml({ ...request!, clientName: 'Platinum Official CLI' });
    expect(html).toContain('127.0.0.1:8765');
    expect(html).toContain('not verified by Platinum');

    // …and that host is where the provider really sends the code.
    const consent = await fetch(`${base}/api/auth/oauth2/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie },
      body: JSON.stringify({ accept: true, oauth_query: request!.oauthQuery }),
    });
    expect([200, 302]).toContain(consent.status);
    const location = consent.status === 302
      ? consent.headers.get('location')!
      : (await consent.json() as any).url;
    const callback = new URL(location);
    expect(callback.host).toBe('127.0.0.1:8765');
    expect(callback.searchParams.get('code')).toBeString();

    // A consent URL whose redirect_uri was swapped after signing shows the
    // swapped host, but the provider refuses it: what the page shows is only
    // ever the destination of a request that can succeed.
    const tampered = new URLSearchParams(consentUrl.searchParams);
    tampered.set('redirect_uri', 'https://attacker.example/callback');
    const forged = await fetch(`${base}/api/auth/oauth2/consent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base, cookie },
      body: JSON.stringify({ accept: true, oauth_query: tampered.toString() }),
    });
    expect(forged.status).toBe(400);
  });
});
