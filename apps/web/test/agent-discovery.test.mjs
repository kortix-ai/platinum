import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  acceptsMarkdown,
  AGENT_LINK_HEADER,
  API_CATALOG,
  AUTH_MD,
  HOMEPAGE_MARKDOWN,
  MCP_SERVER_CARD,
  PROTECTED_RESOURCE_METADATA,
} from '../lib/agent-discovery.ts';

describe('agent discovery documents', () => {
  test('negotiates text/markdown while respecting q=0', () => {
    expect(acceptsMarkdown('text/html, text/markdown')).toBe(true);
    expect(acceptsMarkdown('text/markdown; q=0.8, text/html')).toBe(true);
    expect(acceptsMarkdown('text/markdown;q=0, text/html')).toBe(false);
    expect(acceptsMarkdown(null)).toBe(false);
  });

  test('advertises registered discovery relations', () => {
    for (const relation of ['api-catalog', 'service-desc', 'service-doc', 'describedby']) {
      expect(AGENT_LINK_HEADER).toContain(`rel="${relation}"`);
    }
  });

  test('publishes a complete API catalog entry', () => {
    const entry = API_CATALOG.linkset[0];
    expect(entry.anchor).toBe('https://api.platinum.dev/v1');
    expect(entry['service-desc'][0].href).toEndWith('/openapi.json');
    expect(entry['service-doc'][0].href).toEndWith('/docs/api');
    expect(entry.status[0].href).toEndWith('/status.json');
  });

  test('publishes OAuth resource metadata and the executable agent flow', () => {
    expect(PROTECTED_RESOURCE_METADATA.bearer_methods_supported).toEqual(['header']);
    expect(PROTECTED_RESOURCE_METADATA.authorization_servers).toEqual(['https://api.platinum.dev']);
    expect(AUTH_MD).toContain('/api/auth/oauth2/register');
    expect(AUTH_MD).toContain('/api/auth/oauth2/authorize');
    expect(AUTH_MD).toContain('PKCE S256');
    expect(AUTH_MD).toContain('resource=https://api.platinum.dev');
    expect(AUTH_MD).toContain('pt_live_...');
    expect(AUTH_MD).not.toContain('does not currently operate an OAuth');
  });

  // The web copy of the scope list is synced by hand with OAUTH_RESOURCE_SCOPES (apps/api/src/oauth.ts), and the sync
  // slipped: the API has granted volumes:* since #197 (2026-07-23) and browsers:* since #3241 (2026-11-15), while
  // auth.md (the resource_documentation the API's own protected-resource metadata names) listed only sandboxes,
  // templates and apps, so an agent reading it never learned it could ask for them. Read the API's list from source.
  test('the scope list and auth.md match the API\'s OAUTH_RESOURCE_SCOPES', () => {
    const oauth = readFileSync(new URL('../../api/src/oauth.ts', import.meta.url), 'utf8');
    const block = oauth.match(/export const OAUTH_RESOURCE_SCOPES = \[([\s\S]*?)\] as const/);
    expect(block).toBeTruthy();
    const api = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(api).toContain('volumes:read');
    expect(PROTECTED_RESOURCE_METADATA.scopes_supported).toEqual(api);
    const scopes = AUTH_MD.slice(AUTH_MD.indexOf('## Scopes'), AUTH_MD.indexOf('## Refresh and revoke'));
    for (const s of api) expect(scopes).toContain(`\`${s}\``);
  });

  test('publishes current and compatibility MCP card fields', () => {
    expect(MCP_SERVER_CARD.remotes[0].url).toBe('https://api.platinum.dev/mcp');
    expect(MCP_SERVER_CARD.serverInfo.name).toBe('platinum');
    expect(MCP_SERVER_CARD.capabilities).toHaveProperty('tools');
  });

  test('homepage markdown links the machine-readable surfaces', () => {
    expect(HOMEPAGE_MARKDOWN).toContain('/.well-known/api-catalog');
    expect(HOMEPAGE_MARKDOWN).toContain('/.well-known/agent-skills/index.json');
    expect(HOMEPAGE_MARKDOWN).toContain('/auth.md');
  });
});
