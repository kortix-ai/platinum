import { describe, expect, test } from 'bun:test';
import {
  OAUTH_SUPPORTED_SCOPES,
  oauthAgentAuthMetadata,
  platinumScopesFromOAuth,
  renderOAuthConsentHtml,
  renderOAuthLoginHtml,
} from './oauth';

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
