import { describe, expect, test } from 'bun:test';
import {
  MCP_OAUTH_SCOPES,
  OAUTH_EXCLUDED_SCOPE_RESOURCES,
  OAUTH_RESOURCE_SCOPES,
  OAUTH_SUPPORTED_SCOPES,
  oauthAgentAuthMetadata,
  oauthResourceAudiences,
  platinumScopesFromOAuth,
  protectedResourceMetadata,
  renderOAuthConsentHtml,
  renderOAuthLoginHtml,
} from './oauth';
import { SCOPE_RESOURCES } from './scopes';

describe('OAuth agent discovery helpers', () => {
  test('agent_auth points at Better Auth OAuth Provider endpoints', () => {
    const metadata = oauthAgentAuthMetadata('https://api.platinum.dev');
    expect(metadata.agent_auth.register_uri).toBe('https://api.platinum.dev/api/auth/oauth2/register');
    expect(metadata.agent_auth.claim_uri).toBe('https://api.platinum.dev/api/auth/oauth2/authorize');
    expect(metadata.agent_auth.anonymous.claim_uri).toBe('https://api.platinum.dev/api/auth/oauth2/authorize');
    expect(metadata.agent_auth.revocation_uri).toBe('https://api.platinum.dev/api/auth/oauth2/revoke');
    expect(metadata.agent_auth.identity_types_supported).toEqual(['anonymous']);
  });

  test('identity scopes never become Platinum API permissions', () => {
    expect(platinumScopesFromOAuth('openid profile email offline_access')).toEqual([]);
    expect(platinumScopesFromOAuth('openid sandboxes:read templates:write')).toEqual([
      'sandboxes:read',
      'templates:write',
    ]);
    expect(OAUTH_SUPPORTED_SCOPES).toContain('apps:write');
  });

  test('login and consent preserve the provider-signed oauth_query safely', () => {
    const query = 'client_id=agent&scope=openid%20sandboxes%3Aread&sig=a%22%3E%3Cscript%3E';
    const login = renderOAuthLoginHtml(query);
    const consent = renderOAuthConsentHtml({
      clientId: 'agent', clientName: '<Agent>', oauthQuery: query,
      scopes: ['openid', 'sandboxes:read'],
    });
    expect(login).toContain('name="oauth_query"');
    expect(consent).toContain('name="oauth_query"');
    expect(login).not.toContain('<script>');
    expect(consent).toContain('&lt;Agent&gt;');
    expect(consent).toContain('sandboxes:read');
  });
});

describe('the OAuth scope surface is a deliberate subset of the API-key one', () => {
  test('the advertised list is exactly the scopeable resources minus the exclusions', () => {
    // Drift detector, both directions. A new resource must NOT reach the OAuth
    // surface by merely existing (registration here is dynamic AND
    // unauthenticated), and an existing one must not silently drop out. If this
    // fails, decide: add it below, or add it to OAUTH_EXCLUDED_SCOPE_RESOURCES.
    const excluded = new Set<string>(OAUTH_EXCLUDED_SCOPE_RESOURCES);
    const expected = [
      '*',
      ...SCOPE_RESOURCES.filter((r) => !excluded.has(r.key))
        .flatMap((r) => [`${r.key}:read`, `${r.key}:write`]),
    ];
    expect(([...OAUTH_RESOURCE_SCOPES] as string[]).sort()).toEqual(expected.sort());
  });

  test('no secrets scope is grantable over OAuth', () => {
    expect(OAUTH_EXCLUDED_SCOPE_RESOURCES).toContain('secrets');
    for (const s of OAUTH_SUPPORTED_SCOPES) expect(s.startsWith('secrets')).toBe(false);
  });

  test('a requested secrets scope is dropped, never normalized onto the credential', () => {
    expect(platinumScopesFromOAuth('openid secrets:use')).toEqual([]);
    expect(platinumScopesFromOAuth('secrets:read secrets:write secrets:*')).toEqual([]);
    // …and it does not poison a grant that also asks for legitimate scopes.
    expect(platinumScopesFromOAuth('sandboxes:read secrets:use')).toEqual(['sandboxes:read']);
  });

  test('every advertised resource scope is a real, mintable scope', () => {
    expect(OAUTH_SUPPORTED_SCOPES).toContain('apps:write');
    expect(OAUTH_SUPPORTED_SCOPES).toContain('sandboxes:read');
    expect(platinumScopesFromOAuth([...OAUTH_RESOURCE_SCOPES].filter((s) => s !== '*').join(' ')))
      .toEqual(['sandboxes:read', 'sandboxes:write', 'templates:read', 'templates:write',
        'volumes:read', 'volumes:write', 'apps:read', 'apps:write', 'browsers:read', 'browsers:write']);
  });
});

describe('MCP clients can complete OAuth', () => {
  // MCP SDK <= 1.29 and pydantic-based clients send the metadata's resource as
  // a parsed URL's href: a pathless origin gains a trailing slash. Exact-match
  // resources refused it with invalid_target before the sign-in page.
  test('the trailing-slash spelling of the API is an accepted resource and audience', () => {
    const aud = oauthResourceAudiences('https://api.platinum.dev');
    expect(aud).toContain(new URL('https://api.platinum.dev').href);
    expect(aud).toEqual(['https://api.platinum.dev', 'https://api.platinum.dev/', 'https://api.platinum.dev/mcp']);
  });

  test('the /mcp protected-resource document names a resource a client sends back unchanged', () => {
    const api = 'https://api.platinum.dev';
    const mcp = protectedResourceMetadata(`${api}/mcp`, api);
    expect(mcp.resource).toBe('https://api.platinum.dev/mcp');
    // What a client sends after parsing it, and the authorization server accepts.
    expect(new URL(mcp.resource).href).toBe(mcp.resource);
    expect(oauthResourceAudiences(api)).toContain(new URL(mcp.resource).href);
    expect(mcp.authorization_servers).toEqual([api]);
    expect(protectedResourceMetadata(api, api).resource).toBe(api);
  });

  test('the /mcp challenge scopes ask for a refresh token and only grantable scopes', () => {
    expect(MCP_OAUTH_SCOPES).toContain('offline_access');
    for (const scope of MCP_OAUTH_SCOPES) {
      expect(OAUTH_SUPPORTED_SCOPES as readonly string[]).toContain(scope);
    }
    expect(MCP_OAUTH_SCOPES).not.toContain('*');
  });
});
