import { describe, expect, test } from 'bun:test';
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
