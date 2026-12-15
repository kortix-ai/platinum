// "Continue with Google" on the OAuth sign-in page resumes the authorization.
//
// A person whose account has no password (signed up with Google) starts at
// /oauth/login with a provider-signed oauth_query. The button posts it to
// /oauth/social (oauthSocial.ts), Google signs them in, and Better Auth's
// callback must land on the consent page of THAT authorization, not on the
// dashboard. Google's token endpoint is faked here; everything on Platinum's
// side is the real auth handler and database.
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';

const pg = intPg(2);
const googleEmail = `oauth-google-${crypto.randomUUID()}@example.com`;
const redirectUri = 'http://127.0.0.1:8766/callback';
const createdClients: string[] = [];

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let auth: any;
let startOAuthSocialSignIn: typeof import('./oauthSocial')['startOAuthSocialSignIn'];
const realFetch = globalThis.fetch;

function setCookies(headers: Headers): string[] {
  return typeof (headers as any).getSetCookie === 'function'
    ? (headers as any).getSetCookie() as string[]
    : [headers.get('set-cookie') ?? ''].filter(Boolean);
}
const cookieHeader = (headers: Headers) => setCookies(headers).map((v) => v.split(';', 1)[0]).join('; ');

// An unsigned ID token: Better Auth's code flow decodes the token endpoint's
// id_token without verifying it (it came straight from Google over TLS).
function idToken(claims: Record<string, unknown>): string {
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(claims)}.sig`;
}

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  base = `http://127.0.0.1:${late.port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'oauth_social_integration_secret_long_enough_1234567890';
  process.env.PT_SIGNUP_MODE = 'open';
  process.env.GOOGLE_CLIENT_ID = 'test-google-client.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'test-google-secret';
  ({ auth } = await import('./auth/index'));
  ({ startOAuthSocialSignIn } = await import('./oauthSocial'));
  server = late.serve((req) => auth.handler(req));

  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const now = Math.floor(Date.now() / 1000);
      return Response.json({
        access_token: 'google-access', token_type: 'Bearer', expires_in: 3600, scope: 'openid email profile',
        id_token: idToken({
          iss: 'https://accounts.google.com', aud: process.env.GOOGLE_CLIENT_ID, sub: `g-${crypto.randomUUID()}`,
          email: googleEmail, email_verified: true, name: 'Google Person', iat: now, exp: now + 3600,
        }),
      });
    }
    return realFetch(input, init);
  }) as typeof fetch;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  server?.stop(true);
  if (DB_READY) {
    for (const clientId of createdClients) await pg`DELETE FROM bauth_oauth_client WHERE client_id = ${clientId}`;
    await pg`DELETE FROM bauth_user WHERE email = ${googleEmail}`;
  }
  await pg.end();
});

describe('OAuth sign-in with Google', () => {
  dbTest('the Google button resumes the authorization at the consent page', async () => {
    const registration = await fetch(`${base}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'MCP client', redirect_uris: [redirectUri], token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      }),
    });
    expect(registration.status).toBe(201);
    const { client_id: clientId } = await registration.json() as any;
    createdClients.push(clientId);

    // No session: the authorize step sends the browser to the sign-in page.
    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
    const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri, response_type: 'code',
      scope: 'openid offline_access sandboxes:read', code_challenge: challenge, code_challenge_method: 'S256',
      resource: base, state: 'social-state',
    }).toString();
    const toLogin = await fetch(authorize, { redirect: 'manual' });
    expect(toLogin.status).toBe(302);
    const login = new URL(toLogin.headers.get('location')!, base);
    expect(login.pathname).toBe('/oauth/login');
    const oauthQuery = login.searchParams.toString();
    expect(oauthQuery).toContain('sig=');

    // A tampered query is refused before anyone is sent to Google.
    const tampered = await startOAuthSocialSignIn(
      new Request(`${base}/oauth/social`, { method: 'POST', headers: { origin: base } }),
      { provider: 'google', oauthQuery: oauthQuery.replace('social-state', 'other-state') },
      (r) => auth.handler(r), ['google'],
    );
    expect(tampered.ok).toBe(false);

    // "Continue with Google": a redirect to Google with Platinum's callback.
    const started = await startOAuthSocialSignIn(
      new Request(`${base}/oauth/social`, { method: 'POST', headers: { origin: base } }),
      { provider: 'google', oauthQuery },
      (r) => auth.handler(r), ['google'],
    );
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.response.status).toBe(302);
    const google = new URL(started.response.headers.get('location')!);
    expect(google.origin).toBe('https://accounts.google.com');
    expect(google.searchParams.get('redirect_uri')).toBe(`${base}/api/auth/callback/google`);
    const state = google.searchParams.get('state')!;
    expect(state).toBeString();
    const stateCookies = cookieHeader(started.response.headers);

    // Google sends the browser back with a code.
    const callback = await fetch(`${base}/api/auth/callback/google?code=google-code&state=${encodeURIComponent(state)}`, {
      redirect: 'manual',
      headers: { cookie: stateCookies, 'sec-fetch-mode': 'navigate', accept: 'text/html' },
    });
    expect(callback.status).toBe(302);
    expect(cookieHeader(callback.headers)).toContain('pt.session_token=');
    const next = new URL(callback.headers.get('location')!, base);
    expect(next.pathname).toBe('/oauth/consent');
    expect(next.searchParams.get('client_id')).toBe(clientId);
    expect(next.searchParams.get('state')).toBe('social-state');
    expect(next.searchParams.get('sig')).toBeString();
  });
});
