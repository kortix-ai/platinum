import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { DB_READY, dbTest, intPg } from './test/integration';
import { lateServer } from './test/lateServer';

const pg = intPg(2);
const email = `oauth-agent-${crypto.randomUUID()}@example.com`;
const mcpEmail = `oauth-mcp-${crypto.randomUUID()}@example.com`;
const password = 'correct horse battery staple';
const redirectUri = 'http://127.0.0.1:8765/callback';
const createdClients: string[] = [];

let base = '';
let server: ReturnType<typeof Bun.serve> | undefined;
let auth: any;
let authenticateRequest: typeof import('./auth')['authenticateRequest'];
let MCP_OAUTH_SCOPES: readonly string[];
let purgeExpiredTokens: typeof import('./auth/tokenPurge')['purgeExpiredTokens'];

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
      ...(init.headers ?? {}),
    },
  });
}

beforeAll(async () => {
  if (!DB_READY) return;
  const late = lateServer();
  const port = late.port;
  base = `http://127.0.0.1:${port}`;
  process.env.PT_AUTH_BASE_URL = base;
  process.env.PT_PUBLIC_API_URL = base;
  process.env.PT_AUTH_TRUSTED_ORIGINS = base;
  process.env.PT_BAUTH_SECRET = 'oauth_integration_secret_that_is_long_enough_123456789';
  process.env.PT_SIGNUP_MODE = 'open';
  ({ auth } = await import('./auth/index'));
  ({ authenticateRequest } = await import('./auth'));
  ({ MCP_OAUTH_SCOPES } = await import('./oauth'));
  ({ purgeExpiredTokens } = await import('./auth/tokenPurge'));
  server = late.serve((req) => auth.handler(req));
});

afterAll(async () => {
  server?.stop(true);
  if (DB_READY) {
    for (const clientId of createdClients) {
      await pg`DELETE FROM bauth_oauth_client WHERE client_id = ${clientId}`;
    }
    await pg`DELETE FROM bauth_user WHERE email = ${email}`;
    await pg`DELETE FROM bauth_user WHERE email = ${mcpEmail}`;
  }
  await pg.end();
});

describe('agent OAuth flow', () => {
  dbTest('publishes native metadata and safely registers a public client', async () => {
    const { oauthProviderAuthServerMetadata } = await import('@better-auth/oauth-provider');
    const metadataResponse = await oauthProviderAuthServerMetadata(auth)(
      new Request(`${base}/.well-known/oauth-authorization-server`),
    );
    expect(metadataResponse.status).toBe(200);
    const metadata = await metadataResponse.json() as any;
    expect(metadata.issuer).toBe(base);
    expect(metadata.authorization_endpoint).toBe(`${base}/api/auth/oauth2/authorize`);
    expect(metadata.registration_endpoint).toBe(`${base}/api/auth/oauth2/register`);
    expect(metadata.code_challenge_methods_supported).toEqual(['S256']);
    expect(metadata.grant_types_supported).not.toContain('client_credentials');

    const rejected = await request('/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Unsafe agent',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        skip_consent: true,
      }),
    });
    expect(rejected.status).toBe(400);
  });

  dbTest('completes PKCE, verifies the JWT, and enforces live tenant state', async () => {
    const registration = await request('/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Integration agent',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: 'openid profile offline_access sandboxes:read',
      }),
    });
    expect(registration.status).toBe(201);
    const registered = await registration.json() as any;
    expect(registered.client_id).toBeString();
    expect(registered.client_secret).toBeUndefined();
    createdClients.push(registered.client_id);

    const signup = await request('/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'OAuth Agent Owner' }),
    });
    expect(signup.status).toBe(200);
    const cookie = cookieHeader(signup.headers);
    expect(cookie).toContain('pt.session_token=');

    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challengeBytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
    const challenge = Buffer.from(challengeBytes).toString('base64url');
    const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      client_id: registered.client_id,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid profile offline_access sandboxes:read',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource: base,
      state: 'integration-state',
    }).toString();

    const missingPkce = new URL(authorize);
    missingPkce.searchParams.delete('code_challenge');
    missingPkce.searchParams.delete('code_challenge_method');
    const missingPkceResponse = await fetch(missingPkce, { headers: { cookie }, redirect: 'manual' });
    expect(missingPkceResponse.status).toBe(302);
    const pkceError = new URL(missingPkceResponse.headers.get('location')!);
    expect(pkceError.origin + pkceError.pathname).toBe(redirectUri);
    expect(pkceError.searchParams.get('error')).toBe('invalid_request');

    const authorization = await fetch(authorize, { headers: { cookie }, redirect: 'manual' });
    expect(authorization.status).toBe(302);
    const consentLocation = authorization.headers.get('location');
    expect(consentLocation).toContain('/oauth/consent?');
    const oauthQuery = new URL(consentLocation!, base).searchParams.toString();
    expect(oauthQuery).toContain('sig=');

    const consent = await request('/oauth2/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
    });
    expect([200, 302]).toContain(consent.status);
    const consentBody = consent.status === 302 ? null : await consent.json() as any;
    const callbackLocation = consent.status === 302
      ? consent.headers.get('location')
      : consentBody.url;
    const callback = new URL(callbackLocation!);
    expect(callback.searchParams.get('state')).toBe('integration-state');
    const code = callback.searchParams.get('code');
    expect(code).toBeString();

    const tokenResponse = await request('/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: registered.client_id,
        redirect_uri: redirectUri,
        code: code!,
        code_verifier: verifier,
        resource: base,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json() as any;
    expect(tokens.access_token.split('.')).toHaveLength(3);
    expect(tokens.refresh_token).toStartWith('pt_refresh_');

    const authCtx = await authenticateRequest(
      `Bearer ${tokens.access_token}`,
      undefined,
      new Request(`${base}/v1/sandboxes`, { headers: { authorization: `Bearer ${tokens.access_token}` } }),
    );
    expect(authCtx?.role).toBe('org');
    expect(authCtx?.sessionId).toBeUndefined();
    expect(authCtx?.scopes).toEqual(['sandboxes:read']);
    expect(authCtx?.orgId).toBeString();

    const payload = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.iss).toBe(base);
    expect(payload.aud).toContain(base);
    expect(payload.org_id).toBe(authCtx?.orgId);

    await pg`UPDATE bauth_user SET role = 'admin' WHERE id = ${authCtx!.userId!}`;
    expect((await authenticateRequest(`Bearer ${tokens.access_token}`, undefined, new Request(`${base}/v1/me`)))?.role).toBe('org');

    await pg`UPDATE bauth_oauth_client SET disabled = true WHERE client_id = ${registered.client_id}`;
    expect(await authenticateRequest(`Bearer ${tokens.access_token}`, undefined, new Request(`${base}/v1/me`))).toBeNull();
    await pg`UPDATE bauth_oauth_client SET disabled = false WHERE client_id = ${registered.client_id}`;

    await pg`DELETE FROM bauth_session WHERE id = ${payload.sid}`;
    expect(await authenticateRequest(`Bearer ${tokens.access_token}`, undefined, new Request(`${base}/v1/me`))).toBeNull();
  });
  // The flow an MCP client runs from the /mcp 401: register with no scope,
  // request the challenge's scopes, and name the resource the way MCP SDK
  // <= 1.29 and pydantic-based clients do, as `new URL(resource).href`, which
  // adds a trailing slash to a pathless origin. That spelling used to fail the
  // authorize redirect with invalid_target, before the sign-in page.
  dbTest('an MCP client signs in with the slash resource and keeps access with a refresh token', async () => {
    const resource = new URL(base).href;
    expect(resource).toBe(`${base}/`);

    const registration = await request('/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'MCP client',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      }),
    });
    expect(registration.status).toBe(201);
    const { client_id: clientId } = await registration.json() as any;
    createdClients.push(clientId);

    const signup = await request('/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: mcpEmail, password, name: 'MCP Owner' }),
    });
    expect(signup.status).toBe(200);
    const cookie = cookieHeader(signup.headers);

    const verifier = crypto.randomUUID() + crypto.randomUUID();
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
    const authorize = new URL(`${base}/api/auth/oauth2/authorize`);
    authorize.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: MCP_OAUTH_SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
      state: 'mcp-state',
    }).toString();
    const authorization = await fetch(authorize, { headers: { cookie }, redirect: 'manual' });
    expect(authorization.status).toBe(302);
    const consentLocation = authorization.headers.get('location')!;
    expect(new URL(consentLocation, base).searchParams.get('error')).toBeNull();
    expect(consentLocation).toContain('/oauth/consent?');

    const consent = await request('/oauth2/consent', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ accept: true, oauth_query: new URL(consentLocation, base).searchParams.toString() }),
    });
    expect([200, 302]).toContain(consent.status);
    const callback = new URL(consent.status === 302 ? consent.headers.get('location')! : (await consent.json() as any).url);
    const code = callback.searchParams.get('code');
    expect(code).toBeString();

    const token = await request('/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', client_id: clientId, redirect_uri: redirectUri,
        code: code!, code_verifier: verifier, resource,
      }),
    });
    expect(token.status).toBe(200);
    const tokens = await token.json() as any;
    expect(tokens.refresh_token).toStartWith('pt_refresh_');
    const payload = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString('utf8'));
    expect(payload.aud).toContain(resource);

    const mcpRequest = (accessToken: string) => new Request(`${base}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${accessToken}` } });
    const ctx = await authenticateRequest(`Bearer ${tokens.access_token}`, undefined, mcpRequest(tokens.access_token));
    expect(ctx?.role).toBe('org');
    expect(ctx?.scopes).toEqual(expect.arrayContaining(['sandboxes:write', 'volumes:write', 'browsers:write']));

    // The connector's next access token, 15 minutes on.
    const refresh = async (refresh_token: string) => {
      const res = await request('/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token, resource }),
      });
      return { status: res.status, ...await res.json() as any };
    };
    const next = await refresh(tokens.refresh_token);
    expect(next.status).toBe(200);
    expect(next.access_token).not.toBe(tokens.access_token);
    expect((await authenticateRequest(`Bearer ${next.access_token}`, undefined, mcpRequest(next.access_token)))?.orgId).toBe(ctx?.orgId);

    // Two months on, the used token's row goes (auth/tokenPurge.ts). Whoever still sends it gets the answer of
    // before, and the connector stays signed in.
    await pg`UPDATE bauth_oauth_refresh_token SET expires_at = now() - interval '31 days' WHERE client_id = ${clientId} AND revoked IS NOT NULL`;
    expect(await refresh(tokens.refresh_token)).toMatchObject({ status: 400, error: 'invalid_grant' });
    await purgeExpiredTokens();
    expect([...await pg`SELECT revoked FROM bauth_oauth_refresh_token WHERE client_id = ${clientId}`]).toEqual([{ revoked: null }]);
    expect(await refresh(tokens.refresh_token)).toMatchObject({ status: 400, error: 'invalid_grant' });
    const last = await refresh(next.refresh_token);
    expect(last.status).toBe(200);
    // A used one that has not expired is noticed as ever, and ends the sign-in.
    await purgeExpiredTokens();
    expect((await refresh(next.refresh_token)).status).toBe(400);
    expect(await refresh(last.refresh_token)).toMatchObject({ status: 400, error: 'invalid_grant' });
  });
});
