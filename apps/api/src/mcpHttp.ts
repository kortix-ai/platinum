// Authenticated MCP Streamable HTTP transport.
//
// A fresh server + stateless transport is created for every request, matching
// the MCP SDK's Hono/Bun reference pattern. Tool implementations remain in the
// published @platinum-dev/mcp package and all control-plane calls still travel
// through @platinum-dev/sdk, so stdio and HTTP expose one tool contract.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Platinum } from '@platinum-dev/sdk';
import { buildServer, mcpFetch } from '@platinum-dev/mcp';
import { authenticateRequest } from './auth';
import { isDashboardOrigin } from './dashboardOrigins';

const RESOURCE_METADATA = 'https://api.platinum.dev/.well-known/oauth-protected-resource';

function unauthorized(): Response {
  return Response.json(
    { error: 'unauthorized', code: 'unauthorized' },
    {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${RESOURCE_METADATA}"`,
      },
    },
  );
}

export async function handleMcpHttp(request: Request): Promise<Response> {
  // Browser-originated MCP calls are accepted only from the same allowlist as
  // the dashboard. Native MCP clients normally send no Origin header.
  const origin = request.headers.get('origin');
  if (origin && !isDashboardOrigin(origin)) {
    return Response.json(
      { error: 'origin not allowed', code: 'origin_forbidden' },
      { status: 403 },
    );
  }

  const authorization = request.headers.get('authorization') ?? undefined;
  const auth = await authenticateRequest(authorization, undefined, request);
  if (!auth) return unauthorized();

  const token = authorization?.replace(/^Bearer\s+/i, '').trim();
  if (!token) return unauthorized();

  const requestOrigin = new URL(request.url).origin;
  const apiUrl = process.env.PT_PUBLIC_API_URL
    ?? (process.env.PT_PRODUCTION === '1' ? 'https://api.platinum.dev' : requestOrigin);
  const client = new Platinum({ apiUrl, token, fetch: mcpFetch() });
  const server = buildServer(client);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  await server.connect(transport);
  return transport.handleRequest(request);
}
