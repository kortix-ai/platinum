// Authenticated MCP Streamable HTTP transport.
//
// A fresh server + stateless transport is created for every request, matching
// the MCP SDK's Hono/Bun reference pattern. Tool implementations remain in the
// published @platinum-dev/mcp package and all control-plane calls still travel
// through @platinum-dev/sdk, so stdio and HTTP expose one tool contract.

import { discoveryApiUrl, HOSTED_API_URL, publicApiUrl } from './publicUrl';
import { buildServer, mcpFetch, Platinum } from '../../../packages/mcp/src/server.ts';
import { authenticateRequest } from './auth';
import { isDashboardOrigin } from './dashboardOrigins';
import { newMcpTransport } from './mcpTransport';

const resourceMetadata = () => `${discoveryApiUrl()}/.well-known/oauth-protected-resource`;

function unauthorized(): Response {
  return Response.json(
    { error: 'unauthorized', code: 'unauthorized' },
    {
      status: 401,
      headers: {
        'www-authenticate': `Bearer resource_metadata="${resourceMetadata()}"`,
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

  // Stateless: every message is a POST. A GET used to open the transport's
  // standalone SSE stream, which nothing here ever writes to or closes (a 15 s
  // keepalive outlives the idle timeout), each one holding a whole server,
  // transport and client (~733 KB): one key could open thousands. The MCP spec
  // lets a server with no standalone stream answer 405, and SDK clients read it
  // as "no stream". After auth, so an unauthenticated probe still gets the 401
  // that points it at the OAuth metadata.
  if (request.method !== 'POST') {
    return Response.json(
      { error: 'this MCP endpoint is stateless: send JSON-RPC messages with POST', code: 'method_not_allowed' },
      { status: 405, headers: { allow: 'POST' } },
    );
  }

  const requestOrigin = new URL(request.url).origin;
  const apiUrl = publicApiUrl(process.env.PT_PRODUCTION === '1' ? HOSTED_API_URL : requestOrigin);
  const client = new Platinum({ apiUrl, token, fetch: mcpFetch() });
  const server = buildServer(client);
  const transport = newMcpTransport();

  await server.connect(transport);
  return transport.handleRequest(request);
}
