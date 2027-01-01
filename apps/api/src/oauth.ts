// OAuth/OIDC authorization-server contract shared by Better Auth, the public
// discovery aliases, and the resource server. Keep this file free of database
// imports so metadata and claim mapping remain cheap to unit test.

import { normalizeScopes } from './scopes';
import { HOSTED_API_URL, publicApiUrl, selfHostedApiOrigin } from './publicUrl';
import { isSandboxPreviewHost } from './auth/sandboxOrigins';

const OAUTH_IDENTITY_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

// Scopeable resources deliberately NOT grantable over OAuth.
//
// `secrets` is excluded. Client registration here is dynamic AND unauthenticated
// (auth/index.ts: allowDynamicClientRegistration + allowUnauthenticatedClient-
// Registration), so any anonymous client can ASK for any listed scope and the
// only barrier is a consent screen rendering raw scope strings. `secrets:use`
// authorizes the egress proxy to write an org credential onto a sandbox's
// outbound requests, and `secrets:write` can edit a secret's allowlist, which is
// disclosure by another route. Neither is recoverable by revoking the grant
// afterwards, and neither is needed by the agent/MCP flows OAuth exists for
// here. Org secrets are reachable only from a deliberately minted API key.
//
// This exclusion governs the enumerated partial grants AND the bare '*'. An
// OAuth '*' is full account access the user consents to under that name, but it
// is narrowed away from the resources on this list: `scopeAllows(..., starExcept)`
// is handed this list for any OAuth-issued credential (server.ts /v1 gate and
// api/secrets.ts hasSecretsUse), so an OAuth '*' is refused secrets + inference
// while still granting everything else. Without that, user consent to a bare
// '*' from an anonymous, dynamically registered client would hand it secrets:use
// (irreversible credential disclosure) and inference spend — exactly what this
// list exists to prevent, sidestepped by one wildcard. A real pt_live_ API key
// with '*' is a different, deliberately minted credential and is UNCHANGED.
//
// This list is hand-written on purpose. Deriving it from SCOPE_RESOURCES would
// mean a future resource joins the OAuth surface by merely existing — the same
// silent-registration bug in the opposite direction. oauth.test.ts asserts the
// two stay in sync modulo this list, so adding a resource fails the test until
// someone decides which side it belongs on.
// `inference` is excluded for the same shape of reason: an anonymous, dynamically
// registered OAuth client should not be able to ASK for a scope that spends an
// org's credits on model inference behind nothing but a consent screen. It is
// reachable only from a deliberately minted API key.
// `caches` too: an entry decides what every later sandbox of the org starts
// from, and the surface is granted per organization while it is experimental,
// so it is reachable only from a deliberately minted API key or a session.
// `agents` too while Platinum Agents is experimental and flag-gated: a session
// runs a model on the org's credits and binds the org's model secret to its
// worker, so it is reachable only from a deliberately minted API key or a session.
export const OAUTH_EXCLUDED_SCOPE_RESOURCES = ['secrets', 'inference', 'caches', 'agents'] as const;

export const OAUTH_RESOURCE_SCOPES = [
  '*',
  'sandboxes:read', 'sandboxes:write',
  'templates:read', 'templates:write',
  'volumes:read', 'volumes:write',
  'apps:read', 'apps:write',
  'browsers:read', 'browsers:write',
] as const;
export const OAUTH_SUPPORTED_SCOPES = [...OAUTH_IDENTITY_SCOPES, ...OAUTH_RESOURCE_SCOPES] as const;

export function oauthIssuer(): string {
  const isProd = process.env.PT_PRODUCTION === '1';
  // A self-hosted control plane's issuer is its own public API URL unless
  // PT_AUTH_BASE_URL says otherwise; the platinum.dev fleet is unchanged.
  return (process.env.PT_AUTH_BASE_URL
    ?? selfHostedApiOrigin()
    ?? (isProd ? HOSTED_API_URL : 'http://localhost:3000')).replace(/\/+$/, '');
}

/**
 * An RFC 9728 protected-resource document. The API's lives at the root
 * well-known path with `resource` = the API origin; the MCP endpoint's at the
 * path-inserted one (/.well-known/oauth-protected-resource/mcp) with
 * `resource` = "<api>/mcp", the URL a client derived it from (RFC 9728 §3.3).
 */
export function protectedResourceMetadata(resource: string, authorizationServer: string) {
  return {
    resource,
    authorization_servers: [authorizationServer],
    bearer_methods_supported: ['header'],
    // One list with the authorization server's: a hand-copied duplicate once
    // advertised scopes it refused, or omitted ones it granted.
    scopes_supported: [...OAUTH_RESOURCE_SCOPES],
    resource_name: 'Platinum API',
    resource_documentation: 'https://www.platinum.dev/auth.md',
    'https://platinum.dev/authentication_methods': ['oauth2', 'api_key'],
    'https://platinum.dev/api_key_management': 'https://platinum.dev/dashboard',
  };
}

export function oauthResource(): string {
  return publicApiUrl(oauthIssuer()).replace(/\/+$/, '');
}

/**
 * Every spelling of this API an access token may name as its audience, which
 * is also every `resource` (RFC 8707) the authorization server accepts.
 *
 * The bare origin, the same origin with a trailing slash, and the MCP endpoint.
 * The slash form is the one MCP clients send for the root document: MCP SDK
 * clients and pydantic-based ones read its `resource` ("https://api.platinum.dev")
 * into a URL and send `url.href`, which is "https://api.platinum.dev/". The provider
 * matches resources exactly, so without this spelling every SDK-based client
 * (Claude, Cursor, VS Code, Codex, connector platforms) got `invalid_target` on
 * its first authorize redirect and never reached the sign-in page: prod held
 * 193 registered clients and not one consent from a real MCP client.
 */
export function oauthResourceAudiences(resource = oauthResource()): string[] {
  return [resource, `${resource}/`, `${resource}/mcp`];
}

/**
 * The scopes the hosted MCP endpoint asks a client to request, sent as the
 * `scope` of its 401 challenge (MCP authorization, scope selection: a client
 * uses the challenge's scope before the metadata's `scopes_supported`).
 *
 * Without it a client requests `scopes_supported`, which lists no
 * `offline_access`, so it gets no refresh token and its connection dies when
 * the 15-minute access token expires. The resource scopes are what the
 * endpoint's default tool groups (read, exec, write) call; a narrower grant at
 * consent still works and a tool outside it answers `insufficient_scope`.
 */
export const MCP_OAUTH_SCOPES = [
  'openid', 'offline_access',
  'sandboxes:read', 'sandboxes:write',
  'templates:read',
  'volumes:read', 'volumes:write',
  'browsers:read', 'browsers:write',
] as const;

export function oauthAgentAuthMetadata(issuer = oauthIssuer()) {
  const authBase = `${issuer}/api/auth`;
  const registerUri = `${authBase}/oauth2/register`;
  const revokeUri = `${authBase}/oauth2/revoke`;
  const authorizeUri = `${authBase}/oauth2/authorize`;
  return {
    agent_auth: {
      skill: 'https://www.platinum.dev/auth.md',
      register_uri: registerUri,
      identity_types_supported: ['anonymous'],
      credential_types_supported: ['oauth2_public_client'],
      // Auth.md discovery clients currently consume both shapes: the flow-
      // specific anonymous block and the profile-level claim_uri. They point at
      // the same human authorization ceremony; neither creates an account or
      // credential without the user's explicit OAuth consent.
      claim_uri: authorizeUri,
      anonymous: {
        credential_types_supported: ['oauth2_public_client'],
        claim_uri: authorizeUri,
      },
      revocation_uri: revokeUri,
    },
  } as const;
}

// Identity-only scopes never grant Platinum API access. Do not call
// normalizeScopes([]): its API-key compatibility behavior returns ['*'].
//
// The filter below is also what ENFORCES OAUTH_EXCLUDED_SCOPE_RESOURCES: a
// token carrying `secrets:use` has it dropped here and never reaches
// normalizeScopes, so it cannot appear on the resulting credential.
export function platinumScopesFromOAuth(scope: string): string[] {
  const resource = scope.split(/\s+/).filter((value) =>
    (OAUTH_RESOURCE_SCOPES as readonly string[]).includes(value),
  );
  return resource.length ? normalizeScopes(resource) : [];
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const htmlShell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} · Platinum</title><style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#e4e4e7;font:14px ui-monospace,SFMono-Regular,Menlo,monospace;padding:24px}.card{width:min(460px,100%);border:1px solid #3f3f46;background:#101014;padding:28px}h1{font-size:20px;margin:0 0 8px}p{color:#a1a1aa;line-height:1.55}label{display:block;color:#a1a1aa;margin:16px 0 6px}input{width:100%;border:1px solid #3f3f46;background:#09090b;color:#fafafa;padding:11px;font:inherit}button,.button{display:inline-block;border:1px solid #71717a;background:#e4e4e7;color:#09090b;padding:10px 14px;font:inherit;text-decoration:none;cursor:pointer}.secondary{background:transparent;color:#d4d4d8}.actions{display:flex;gap:10px;margin-top:22px}.error{color:#fca5a5}.social{margin-top:16px}.social button{width:100%}.or{margin:18px 0 0;font-size:13px;color:#71717a}.scopes{border:1px solid #27272a;background:#09090b;padding:12px;margin:16px 0}.scopes code{display:block;padding:4px 0;color:#d4d4d8}.warn{border:1px solid #854d0e;background:#1c1405;color:#fde68a;padding:10px 12px}.dest{border:1px solid #3f3f46;background:#09090b;padding:12px;margin:8px 0}.dest strong{display:block;color:#fafafa;font-size:16px;word-break:break-all}.dest span{display:block;color:#a1a1aa;margin-top:4px}.uri{word-break:break-all}small{display:block;color:#71717a;margin-top:16px;line-height:1.45}</style></head><body><main class="card">${body}</main></body></html>`;

const SOCIAL_LABELS: Record<string, string> = { google: 'Google', github: 'GitHub' };

/**
 * The sign-in page an OAuth authorization lands on. `socialProviders` adds a
 * "Continue with …" button per provider (oauthSocial.ts); each posts the same
 * signed oauth_query, so the authorization resumes after that sign-in.
 */
export function renderOAuthLoginHtml(oauthQuery: string, error?: string, socialProviders: readonly string[] = []): string {
  const social = oauthQuery ? socialProviders.filter((p) => SOCIAL_LABELS[p]).map((p) => `
<form method="post" action="/oauth/social" class="social">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
<input type="hidden" name="provider" value="${escapeHtml(p)}">
<button type="submit" class="secondary">Continue with ${escapeHtml(SOCIAL_LABELS[p])}</button>
</form>`).join('') : '';
  return htmlShell('Authorize agent', `
<h1>Sign in to authorize an agent</h1>
<p>Use your Platinum account. The next screen shows the client and every requested permission before anything is granted.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}${social}${social ? '<p class="or">or sign in with your email</p>' : ''}
<form method="post" action="/oauth/login">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="actions"><button type="submit">Sign in</button><a class="button secondary" href="https://www.platinum.dev/dashboard#signup">Create account</a></div>
</form><small>Platinum uses OAuth 2.0 Authorization Code with mandatory PKCE S256. Your password is never shared with the client.</small>`);
}

// Where the authorization code goes, as the consent page shows it.
//
// The client name on the page is whatever the registrant chose (registration is
// anonymous and open, auth/index.ts), so on its own it is an invitation to
// consent phishing: "Platinum CLI" can be anybody. The redirect URI is the one
// thing on the page the client cannot dress up: the provider binds it to the
// registered list at /oauth2/authorize and signs it into the query, so the host
// shown here is where the code really lands (a query edited after signing fails
// the signature check on POST). Hosts are shown as WHATWG URL serialises them,
// lowercased and with IDNs in punycode, so a look-alike domain stays visible.
function describeOAuthRedirect(
  uri: string | null | undefined, env: NodeJS.ProcessEnv = process.env,
): { host: string; note: string; uri: string } | null {
  if (!uri) return null;
  let u: URL;
  try { u = new URL(uri); } catch { return null; }
  if (u.protocol === 'https:') {
    if (!u.host) return null;
    // *.sbx.platinum.dev reads as first-party but serves tenant code (M4,
    // auth/sandboxOrigins.ts). Say so, or the platinum.dev suffix vouches for it.
    return {
      host: u.host, uri: u.href,
      note: isSandboxPreviewHost(u.hostname, env)
        ? 'A Platinum sandbox preview. It serves code that a Platinum user deployed; Platinum does not operate it.'
        : 'A website. Continue only if you recognise it.',
    };
  }
  if (u.protocol === 'http:') {
    if (!u.host) return null;
    // better-auth only registers http on a loopback host (SafeUrlSchema); the
    // check is repeated so a row that predates that cannot be described as local.
    const h = u.hostname;
    const loopback = h === 'localhost' || h.endsWith('.localhost') || h === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(h);
    return {
      host: u.host, uri: u.href,
      note: loopback ? 'An app running on this computer (loopback address).' : 'An unencrypted (http) website.',
    };
  }
  // RFC 8252 §7.1 private-use scheme (cursor://, com.example.app:/…): the code
  // goes to whichever app on this device has claimed that scheme.
  const scheme = u.protocol.slice(0, -1);
  return {
    host: u.host ? `${scheme}://${u.host}` : `${scheme}:`, uri: u.href,
    note: `An app on this device that opens ${scheme}: links.`,
  };
}

/**
 * The consent page's reading of the provider's signed authorization query
 * (GET /oauth/consent in server.ts), or null when it is not one: no client or
 * no signature.
 *
 * A missing or unreadable redirect_uri is NOT a refusal here. The provider
 * always signs one into the query (better-auth refuses an authorize request
 * without it), so a query lacking one is forged or truncated — but answering
 * that with a 400 before the session check changed the page's contract: with
 * no session it must answer 401 "Sign in again" whatever the query holds
 * (giga oauth.pages_without_session, regressed by #1881). redirectUri is then
 * '' and the page shows no destination; such a query cannot be approved, since
 * POST re-verifies the signature.
 */
export function oauthConsentRequest(params: URLSearchParams): {
  clientId: string; oauthQuery: string; scopes: string[]; redirectUri: string;
} | null {
  const clientId = params.get('client_id') ?? '';
  if (!clientId || !params.has('sig')) return null;
  const raw = params.get('redirect_uri') ?? '';
  return {
    clientId,
    oauthQuery: params.toString(),
    scopes: (params.get('scope') ?? '').split(/\s+/).filter(Boolean),
    redirectUri: describeOAuthRedirect(raw) ? raw : '',
  };
}

export function renderOAuthConsentHtml(input: {
  clientId: string; clientName: string; oauthQuery: string; scopes: string[];
  redirectUri?: string | null; error?: string;
}): string {
  const scopes = input.scopes.length
    ? input.scopes.map((scope) => `<code>${escapeHtml(scope)}</code>`).join('')
    : '<code>No API permissions requested</code>';
  const dest = describeOAuthRedirect(input.redirectUri);
  const destination = dest ? `
<p>If you allow, the authorization code is sent to:</p>
<div class="dest"><strong>${escapeHtml(dest.host)}</strong><span>${escapeHtml(dest.note)}</span></div>` : '';
  // No client is vetted by Platinum: an anonymous agent registered this one, or
  // any signed-in account did, under a name of its own choosing.
  return htmlShell('Authorize agent', `
<h1>Authorize ${escapeHtml(input.clientName)}</h1>
<p class="warn"><strong>Self-registered client &mdash; not verified by Platinum.</strong> An agent or developer registered it and chose its name, so judge it by where the code is sent, not by its name.</p>
<p>This client wants to act through your Platinum account. Review every permission before continuing.</p>
${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ''}
<div class="scopes">${scopes}</div>${destination}
<form method="post" action="/oauth/consent">
<input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
<div class="actions"><button type="submit" name="accept" value="true">Allow</button><button class="secondary" type="submit" name="accept" value="false">Deny</button></div>
</form><small>Client ID: ${escapeHtml(input.clientId)}.${dest ? ` Redirect URI: <span class="uri">${escapeHtml(dest.uri)}</span>.` : ''} You can revoke the resulting token at any time.</small>`);
}
