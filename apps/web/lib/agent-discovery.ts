import { API_ORIGIN, SITE_ORIGIN } from './site';

export { API_ORIGIN, SITE_ORIGIN };

export const AGENT_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
  '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json;version=3.1"',
  '</docs/api>; rel="service-doc"; type="text/html"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
].join(', ');

export const HOMEPAGE_MARKDOWN = `# Platinum

> The sandbox cloud for AI agents.

Platinum provides hardware-isolated microVM sandboxes for running agent-generated code. Sandboxes boot in about 400 ms, support stop and resume, snapshot and fork, and bill by the second.

## Start

- [Create an account or open the dashboard](${SITE_ORIGIN}/dashboard)
- [Read the quickstart](${SITE_ORIGIN}/docs/quickstart)
- [Browse the API reference](${SITE_ORIGIN}/docs/api)

## Agent resources

- [Agent skill](${SITE_ORIGIN}/.well-known/agent-skills/platinum/SKILL.md)
- [Agent skills index](${SITE_ORIGIN}/.well-known/agent-skills/index.json)
- [API catalog](${SITE_ORIGIN}/.well-known/api-catalog)
- [OpenAPI 3.1 specification](${API_ORIGIN}/openapi.json)
- [MCP server card](${SITE_ORIGIN}/.well-known/mcp/server-card.json)
- [Authentication instructions](${SITE_ORIGIN}/auth.md)
- [Documentation index](${SITE_ORIGIN}/llms.txt)
- [Full documentation corpus](${SITE_ORIGIN}/llms-full.txt)
- [Service status](${API_ORIGIN}/status.json)

## Authentication

Programmatic clients use a scoped Platinum API key in the HTTP \`Authorization: Bearer pt_live_...\` header. Create and revoke keys in the dashboard. See [auth.md](${SITE_ORIGIN}/auth.md) for the exact flow.
`;

export const HOMEPAGE_MARKDOWN_TOKENS = Math.ceil(HOMEPAGE_MARKDOWN.length / 4);

export function acceptsMarkdown(accept: string | null): boolean {
  if (!accept) return false;
  return accept.split(',').some((part) => {
    const [mediaType, ...params] = part.trim().toLowerCase().split(';').map((value) => value.trim());
    if (mediaType !== 'text/markdown') return false;
    const quality = params.find((param) => param.startsWith('q='));
    return quality ? Number(quality.slice(2)) > 0 : true;
  });
}

export const API_CATALOG = {
  linkset: [
    {
      anchor: `${API_ORIGIN}/v1`,
      'service-desc': [
        {
          href: `${API_ORIGIN}/openapi.json`,
          type: 'application/vnd.oai.openapi+json;version=3.1',
        },
      ],
      'service-doc': [{ href: `${SITE_ORIGIN}/docs/api`, type: 'text/html' }],
      status: [{ href: `${API_ORIGIN}/status.json`, type: 'application/json' }],
    },
  ],
};

export const PROTECTED_RESOURCE_METADATA = {
  resource: SITE_ORIGIN,
  bearer_methods_supported: ['header'],
  scopes_supported: [
    '*',
    'sandboxes:read',
    'sandboxes:write',
    'templates:read',
    'templates:write',
    'volumes:read',
    'volumes:write',
    'apps:read',
    'apps:write',
  ],
  resource_name: 'Platinum API',
  resource_documentation: `${SITE_ORIGIN}/auth.md`,
  [`${SITE_ORIGIN}/authentication_method`]: 'api_key',
  [`${SITE_ORIGIN}/api_key_management`]: `${SITE_ORIGIN}/dashboard`,
};

export const MCP_SERVER_CARD = {
  $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
  name: 'dev.platinum/sandboxes',
  title: 'Platinum Sandboxes',
  version: '0.3.0',
  description: 'Run code and manage files in hardware-isolated microVM sandboxes.',
  remotes: [
    {
      type: 'streamable-http',
      url: `${API_ORIGIN}/mcp`,
      supportedProtocolVersions: ['2025-11-25', '2025-06-18', '2025-03-26'],
      headers: [
        {
          name: 'Authorization',
          value: 'Bearer {api_key}',
          variables: {
            api_key: {
              description: 'A scoped Platinum API key created in the dashboard.',
              format: 'string',
              isRequired: true,
              isSecret: true,
            },
          },
        },
      ],
    },
  ],
  repository: {
    source: 'github',
    url: 'https://github.com/kortix-ai/platinum',
    subfolder: 'packages/mcp',
  },
  websiteUrl: `${SITE_ORIGIN}/docs/agents`,
  // Compatibility fields for the earlier SEP-1649 scanner shape. The current
  // v1 schema is open and uses name/version/remotes as its canonical fields.
  serverInfo: { name: 'platinum', version: '0.3.0' },
  transport: { type: 'streamable-http', endpoint: `${API_ORIGIN}/mcp` },
  capabilities: { tools: {} },
};

export const AUTH_MD = `# Platinum auth.md

Platinum APIs and the remote MCP server are for AI agents and other programmatic clients. They authenticate with scoped Platinum API keys.

## Agent registration

- Agent audience: AI agents and other programmatic API clients.
- Registration URI: ${SITE_ORIGIN}/dashboard#signup
- Credential provisioning URI: ${SITE_ORIGIN}/dashboard
- Supported registration method: interactive user signup with verified email or a supported social login.
- Credential type: scoped Platinum API key.

1. Open ${SITE_ORIGIN}/dashboard#signup and create a Platinum account.
2. Open the API keys panel in the dashboard.
3. Create a key with the minimum resource scopes your agent needs.
4. Store the returned \`pt_live_...\` value immediately. Platinum shows it once.

Self-service agent registration is the normal user signup and API-key issuance flow. Platinum does not expose an unauthenticated endpoint that silently creates accounts or credentials.

## Use the credential

Send the key in the standard bearer header:

\`\`\`http
Authorization: Bearer pt_live_...
\`\`\`

The same header authenticates the REST API at ${API_ORIGIN}/v1 and the Streamable HTTP MCP server at ${API_ORIGIN}/mcp.

## Scopes

- \`*\` grants full account API access.
- \`sandboxes:read\` and \`sandboxes:write\` control sandbox access.
- \`templates:read\` and \`templates:write\` control template access.
- \`volumes:read\` and \`volumes:write\` control volume access when enabled.
- \`apps:read\` and \`apps:write\` control app access when enabled.

Write scopes imply read access for the same resource. Use the smallest set that supports the agent's task.

## Revoke or rotate

Delete the key in the dashboard, then create a replacement. Revocation takes effect on the next request.

## Discovery

- Protected resource metadata: ${SITE_ORIGIN}/.well-known/oauth-protected-resource
- API catalog: ${SITE_ORIGIN}/.well-known/api-catalog
- MCP server card: ${SITE_ORIGIN}/.well-known/mcp/server-card.json
- OpenAPI: ${API_ORIGIN}/openapi.json

## OAuth status

Platinum does not currently operate an OAuth 2.0 authorization server for third-party clients. The social OAuth buttons on the login page authenticate human users; they do not issue OAuth access tokens to agents. API keys are the supported agent credential, so Platinum intentionally does not publish misleading OAuth authorization-server or OpenID Provider metadata.
`;
