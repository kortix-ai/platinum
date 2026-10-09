// OAuth/OIDC authorization-server contract shared by Better Auth, the public
// discovery aliases, and the resource server. Keep this file free of database
// imports so metadata and claim mapping remain cheap to unit test.

import { normalizeScopes } from './scopes';

export const OAUTH_IDENTITY_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;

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
// Note this does not constrain '*': an OAuth grant of '*' is full account
// access by definition and the user consents to it under that name. The
// exclusion governs the enumerated, partial grants.
//
// This list is hand-written on purpose. Deriving it from SCOPE_RESOURCES would
// mean a future resource joins the OAuth surface by merely existing — the same
// silent-registration bug in the opposite direction. oauth.test.ts asserts the
// two stay in sync modulo this list, so adding a resource fails the test until
// someone decides which side it belongs on.
// `inference` is excluded for the same shape of reason: an anonymous, dynamically
// registered OAuth client should not be able to ASK for a scope that spends an
// org's credits on model inference behind nothing but a consent screen. It is
// reachable only from a deliberately minted API key. ('*' is unaffected — see above.)
export const OAUTH_EXCLUDED_SCOPE_RESOURCES = ['secrets', 'inference'] as const;

export const OAUTH_RESOURCE_SCOPES = [
  '*',
  'sandboxes:read', 'sandboxes:write',
  'templates:read', 'templates:write',
  'volumes:read', 'volumes:write',
  'apps:read', 'apps:write',
] as const;
export const OAUTH_SUPPORTED_SCOPES = [...OAUTH_IDENTITY_SCOPES, ...OAUTH_RESOURCE_SCOPES] as const;

export function oauthIssuer(): string {
  const isProd = process.env.PT_PRODUCTION === '1';
  return (process.env.PT_AUTH_BASE_URL
    ?? (isProd ? 'https://api.platinum.dev' : 'http://localhost:3000')).replace(/\/+$/, '');
}

export function oauthResource(): string {
  return (process.env.PT_PUBLIC_API_URL ?? oauthIssuer()).replace(/\/+$/, '');
}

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

export function escapeHtml(value: unknown): string {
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
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#09090b;color:#e4e4e7;font:14px ui-monospace,SFMono-Regular,Menlo,monospace;padding:24px}.card{width:min(460px,100%);border:1px solid #3f3f46;background:#101014;padding:28px}h1{font-size:20px;margin:0 0 8px}p{color:#a1a1aa;line-height:1.55}label{display:block;color:#a1a1aa;margin:16px 0 6px}input{width:100%;border:1px solid #3f3f46;background:#09090b;color:#fafafa;padding:11px;font:inherit}button,.button{display:inline-block;border:1px solid #71717a;background:#e4e4e7;color:#09090b;padding:10px 14px;font:inherit;text-decoration:none;cursor:pointer}.secondary{background:transparent;color:#d4d4d8}.actions{display:flex;gap:10px;margin-top:22px}.error{color:#fca5a5}.scopes{border:1px solid #27272a;background:#09090b;padding:12px;margin:16px 0}.scopes code{display:block;padding:4px 0;color:#d4d4d8}small{display:block;color:#71717a;margin-top:16px;line-height:1.45}</style></head><body><main class="card">${body}</main></body></html>`;

export function renderOAuthLoginHtml(oauthQuery: string, error?: string): string {
  return htmlShell('Authorize agent', `
<h1>Sign in to authorize an agent</h1>
<p>Use your Platinum account. The next screen shows the client and every requested permission before anything is granted.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
<form method="post" action="/oauth/login">
<input type="hidden" name="oauth_query" value="${escapeHtml(oauthQuery)}">
<label for="email">Email</label><input id="email" name="email" type="email" autocomplete="username" required>
<label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password" required>
<div class="actions"><button type="submit">Sign in</button><a class="button secondary" href="https://www.platinum.dev/dashboard#signup">Create account</a></div>
</form><small>Platinum uses OAuth 2.0 Authorization Code with mandatory PKCE S256. Your password is never shared with the client.</small>`);
}

export function renderOAuthConsentHtml(input: {
  clientId: string; clientName: string; oauthQuery: string; scopes: string[]; error?: string;
}): string {
  const scopes = input.scopes.length
    ? input.scopes.map((scope) => `<code>${escapeHtml(scope)}</code>`).join('')
    : '<code>No API permissions requested</code>';
  return htmlShell('Authorize agent', `
<h1>Authorize ${escapeHtml(input.clientName)}</h1>
<p>This client wants to act through your Platinum account. Review every permission before continuing.</p>
${input.error ? `<p class="error">${escapeHtml(input.error)}</p>` : ''}
<div class="scopes">${scopes}</div>
<form method="post" action="/oauth/consent">
<input type="hidden" name="oauth_query" value="${escapeHtml(input.oauthQuery)}">
<div class="actions"><button type="submit" name="accept" value="true">Allow</button><button class="secondary" type="submit" name="accept" value="false">Deny</button></div>
</form><small>Client ID: ${escapeHtml(input.clientId)}. You can revoke the resulting token at any time.</small>`);
}
