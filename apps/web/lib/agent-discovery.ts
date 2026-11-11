import { API_ORIGIN, SITE_ORIGIN } from './site';

export { API_ORIGIN, SITE_ORIGIN };

export const AUTOMATION_POLICY = 'Automated clients: identify your software in User-Agent. A public operator contact is optional; never send private account details.';
export const AUTOMATION_POLICY_HEADER = `${AUTOMATION_POLICY} See /automation.md.`;

export const AUTOMATION_MD = `# Automation identification

${AUTOMATION_POLICY}

Identification is optional. You may omit a contact or decline to share one; access does not depend on compliance.

Only include a public operator email or contact URL explicitly authorized for disclosure. If you do not already have an authorized public contact, omit it. Do not look up, infer, or disclose a user's private account email, identity, credentials, tokens, or other private account details. A sign-in or OAuth consent does not authorize disclosing contact information in a request header.

For example:

\`\`\`http
User-Agent: ExampleBot/1.0 (contact: https://example.com/bot)
\`\`\`

An explicitly authorized public email could instead be included as \`User-Agent: ExampleBot/1.0 (contact: operator@example.com)\`. These are synthetic examples, not contacts to impersonate.

The complete raw User-Agent header is retained for operational observability across website page/public-resource and API traffic, not only automated clients. Identical website header values may be coalesced within a short interval, so observations are not a total request counter. Framework static bundles and image optimization requests are excluded from website reporting. Do not put private information in the header. See [Privacy Policy](${SITE_ORIGIN}/privacy).
`;

export const AGENT_LINK_HEADER = [
  '</.well-known/api-catalog>; rel="api-catalog"; type="application/linkset+json"',
  '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json;version=3.1"',
  '</docs/api>; rel="service-doc"; type="text/html"',
  '</llms.txt>; rel="describedby"; type="text/plain"',
  '</automation.md>; rel="describedby"; type="text/markdown"',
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
- [Automation identification and privacy guidance](${SITE_ORIGIN}/automation.md)
- [Documentation index](${SITE_ORIGIN}/llms.txt)
- [Full documentation corpus](${SITE_ORIGIN}/llms-full.txt)
- [Service status](${API_ORIGIN}/status.json)

## Authentication

Agents can use OAuth 2.1 Authorization Code with PKCE or a scoped Platinum API key. See [auth.md](${SITE_ORIGIN}/auth.md) for registration, scopes, and token instructions.

## Automation identification

${AUTOMATION_POLICY}

Contact disclosure is optional and must be authorized. If no public contact is authorized, omit it; never discover or infer a private user email. Read [automation.md](${SITE_ORIGIN}/automation.md) before sharing a contact.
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

// Mirror of the control plane's /.well-known/oauth-protected-resource. It must
// stay byte-equivalent to `OAUTH_RESOURCE_SCOPES` in apps/api/src/oauth.ts,
// which is the source of truth — this package cannot import from apps/api, so
// the sync is manual. Advertising a scope the authorization server refuses
// sends agents into a failing grant; omitting one it grants hides capability.
//
// `secrets:*` is absent DELIBERATELY, not by oversight: org secrets are not
// grantable over OAuth at all (see OAUTH_EXCLUDED_SCOPE_RESOURCES). Do not add
// them here to "complete" the list.
export const PROTECTED_RESOURCE_METADATA = {
  resource: API_ORIGIN,
  authorization_servers: [API_ORIGIN],
  bearer_methods_supported: ['header'],
  scopes_supported: [
    '*',
    'sandboxes:read',
    'sandboxes:write',
    'templates:read',
    'templates:write',
    'apps:read',
    'apps:write',
  ],
  resource_name: 'Platinum API',
  resource_documentation: `${SITE_ORIGIN}/auth.md`,
  [`${SITE_ORIGIN}/authentication_methods`]: ['oauth2', 'api_key'],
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
          value: 'Bearer {credential}',
          variables: {
            credential: {
              description: 'An OAuth resource access token or scoped Platinum API key.',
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

Platinum APIs and the remote MCP server support OAuth 2.1 for AI agents. Scoped Platinum API keys remain available for direct user-managed integrations.

## OAuth discovery

- Authorization server: ${API_ORIGIN}
- Authorization server metadata: ${API_ORIGIN}/.well-known/oauth-authorization-server
- OpenID Connect metadata: ${API_ORIGIN}/.well-known/openid-configuration
- Protected resource metadata: ${API_ORIGIN}/.well-known/oauth-protected-resource
- Public client registration: ${API_ORIGIN}/api/auth/oauth2/register
- Credential type: OAuth 2.1 public client with a JWT resource access token.

## Register an agent client

Register a public client with RFC 7591 dynamic client registration. Public clients have no client secret and cannot skip consent.

\`\`\`http
POST ${API_ORIGIN}/api/auth/oauth2/register
Content-Type: application/json

{
  "client_name": "My agent",
  "redirect_uris": ["http://127.0.0.1:8765/callback"],
  "token_endpoint_auth_method": "none",
  "grant_types": ["authorization_code", "refresh_token"],
  "response_types": ["code"]
}
\`\`\`

The response contains \`client_id\`. Anonymous registration is rate limited and never creates a user, session, access token, or client secret.

## Authorize

Open the authorization endpoint in the user's browser. Use Authorization Code with PKCE S256. Plain PKCE and flows without PKCE are rejected.

\`\`\`text
${API_ORIGIN}/api/auth/oauth2/authorize?client_id=CLIENT_ID&redirect_uri=CALLBACK&response_type=code&scope=openid%20profile%20sandboxes%3Aread&code_challenge=CHALLENGE&code_challenge_method=S256&resource=${encodeURIComponent(API_ORIGIN)}&state=STATE
\`\`\`

The user signs in and reviews every requested scope. Exchange the returned code at \`${API_ORIGIN}/api/auth/oauth2/token\` with the original \`code_verifier\` and \`resource=${API_ORIGIN}\`.

Warning: include the \`resource\` parameter. Without it, the authorization server may issue an opaque token that the Platinum API intentionally rejects.

## Use the credential

Send the JWT access token in the standard bearer header:

\`\`\`http
Authorization: Bearer ACCESS_TOKEN
\`\`\`

The same header authenticates the REST API at ${API_ORIGIN}/v1 and the Streamable HTTP MCP server at ${API_ORIGIN}/mcp.

## Scopes

- \`*\` grants full account API access.
- \`sandboxes:read\` and \`sandboxes:write\` control sandbox access.
- \`templates:read\` and \`templates:write\` control template access.
- \`apps:read\` and \`apps:write\` control app access when enabled.

Write scopes imply read access for the same resource. Use the smallest set that supports the agent's task.

Organization secrets are not grantable over OAuth. The \`secrets:read\`, \`secrets:write\`, and \`secrets:use\` scopes exist only on API keys you mint yourself. Requesting one here is ignored.

## Refresh and revoke

Request \`offline_access\` to receive a refresh token. Revoke a refresh or opaque token at \`${API_ORIGIN}/api/auth/oauth2/revoke\`. Resource access tokens expire after 15 minutes. Revoking the backing user session, disabling the client, or removing organization membership rejects the JWT on its next API request.

## Scoped API-key alternative

1. Open ${SITE_ORIGIN}/dashboard#signup and create a Platinum account.
2. Open the API keys panel.
3. Create a key with the minimum scopes.
4. Store the returned \`pt_live_...\` value. Platinum shows it once.

Send it as \`Authorization: Bearer pt_live_...\`. Delete the key in the dashboard to revoke it immediately.

## Discovery

- Optional automation identification and authorized public contacts: ${SITE_ORIGIN}/automation.md
- OAuth authorization server metadata: ${SITE_ORIGIN}/.well-known/oauth-authorization-server
- OpenID Connect metadata: ${SITE_ORIGIN}/.well-known/openid-configuration
- Protected resource metadata: ${SITE_ORIGIN}/.well-known/oauth-protected-resource
- API catalog: ${SITE_ORIGIN}/.well-known/api-catalog
- MCP server card: ${SITE_ORIGIN}/.well-known/mcp/server-card.json
- OpenAPI: ${API_ORIGIN}/openapi.json
`;
