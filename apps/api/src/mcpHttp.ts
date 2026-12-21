// Authenticated MCP Streamable HTTP transport.
//
// A fresh server + stateless transport is created for every request, matching
// the MCP SDK's Hono/Bun reference pattern. Tool implementations remain in the
// published @platinum-dev/mcp package and all control-plane calls still travel
// through @platinum-dev/sdk, so stdio and HTTP expose one tool contract.

import { discoveryApiUrl, publicApiUrl, publicApiUrlForHost } from './publicUrl';
import { BrowserPool, buildServer, mcpFetch, Platinum, type CdpRoute, type Permission } from '../../../packages/mcp/src/server.ts';
import { ALL_TOOLSETS, registersAnyTool, type Toolset } from '../../../packages/mcp/src/toolsets.ts';
import { browsersEnabled, mcpHostedLeanDefaultEnabled } from './config';
import { authenticateRequest } from './auth';
import { isDashboardOrigin } from './dashboardOrigins';
import { newMcpTransport } from './mcpTransport';
import { matchSandboxHost } from './sandboxProxy';
import { MCP_OAUTH_SCOPES } from './oauth';

/**
 * The browser tools' CDP sockets, dialled through this process's own listener.
 *
 * A CDP URL names the browser's preview host (wss://<port>-<id>.<PT_SBX_DOMAIN>),
 * which this control plane serves itself (sandboxProxy, by Host header). Dialled
 * as given, the socket leaves the machine to come back to it: it needs the public
 * name to resolve from here, the path back in to be open, and this process to
 * trust the certificate its own proxy presents. A self-hosted or lane control
 * plane whose preview certificate comes from a private CA fails that last step,
 * and every page tool answers "Could not open a CDP connection". Same path, same
 * token, same Host: the proxy judges it exactly as it judges a client's socket.
 * Any other host (or a refusal here) is dialled as given.
 */
export function loopbackCdpRoute(cdpUrl: string, port = Number(process.env.PORT ?? 3000)): CdpRoute | undefined {
  let u: URL;
  try { u = new URL(cdpUrl); } catch { return undefined; }
  if ((u.protocol !== 'wss:' && u.protocol !== 'ws:') || !matchSandboxHost(u.host)) return undefined;
  if (!Number.isInteger(port) || port <= 0) return undefined;
  return { url: `ws://127.0.0.1:${port}${u.pathname}${u.search}`, headers: { Host: u.host } };
}

// One pool for every request this process serves: /mcp is stateless per POST,
// so the connections (and each caller's chosen tab) live here, keyed by the
// caller's API URL + key, not in the per-request server.
const hostedBrowserPool = new BrowserPool({ nearRoute: (url) => loopbackCdpRoute(url) });

/**
 * The tool groups a request may name with `?permissions=` (comma-separated). Without it the endpoint
 * registers the server's default groups (read, exec, write). `solve` (browser_captcha_solve) and
 * `manage` (create and delete sandboxes, browsers, volumes and runners; expose ports) are opt-in, as
 * on stdio. The stdio-only switches stay there: a hosted request cannot pin or confine a sandbox,
 * and sandbox_expose makes only private, tokenized URLs (no allowPublicExpose).
 */
export const HOSTED_PERMISSIONS: readonly Permission[] = ['read', 'exec', 'write', 'manage', 'solve'];

/** The groups `?permissions=` asks for: undefined for the default, or why the value is refused. */
export function hostedPermissions(url: URL): { permissions?: Permission[]; error?: string } {
  const raw = url.searchParams.get('permissions');
  if (raw === null) return {};
  const parts = raw.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  const bad = parts.filter((p) => !(HOSTED_PERMISSIONS as readonly string[]).includes(p));
  if (!parts.length || bad.length) {
    return { error: `permissions=${JSON.stringify(raw.slice(0, 100))} is not valid on this endpoint: `
      + `name one or more of ${HOSTED_PERMISSIONS.join(', ')}, comma-separated` };
  }
  return { permissions: [...new Set(parts)] as Permission[] };
}

/** The toolsets a request without ?toolsets= gets when the lean default is on (config.ts:
 *  flags.mcp_hosted_lean_default): secret tools load on request, and browser tools are in it only for
 *  an org that has browsers (the 22 browser tools were 45% of the list, and browsers are off for most). */
export const LEAN_TOOLSETS: readonly Toolset[] = ['sandbox', 'volumes', 'runners'];
export function leanToolsets(browsers: boolean): Toolset[] {
  return browsers ? [...LEAN_TOOLSETS, 'browser'] : [...LEAN_TOOLSETS];
}

/**
 * The product areas `?toolsets=` asks for (comma-separated, or `all` for every area, the opt-in
 * ones included), or why the value is refused. Without the parameter, `defaults` (undefined: the
 * server's DEFAULT_TOOLSETS, every area but the opt-in apps).
 */
export function hostedToolsets(url: URL, defaults?: Toolset[]): { toolsets?: Toolset[]; error?: string } {
  const raw = url.searchParams.get('toolsets');
  if (raw === null) return defaults ? { toolsets: [...defaults] } : {};
  const parts = raw.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  // Every area by name: a server built without toolsets leaves out the opt-in ones (toolsets.ts DEFAULT_TOOLSETS).
  if (parts.length === 1 && parts[0] === 'all') return { toolsets: [...ALL_TOOLSETS] };
  const bad = parts.filter((p) => !(ALL_TOOLSETS as readonly string[]).includes(p));
  if (!parts.length || bad.length) {
    return { error: `toolsets=${JSON.stringify(raw.slice(0, 100))} is not valid on this endpoint: `
      + `name one or more of ${ALL_TOOLSETS.join(', ')}, comma-separated, or all` };
  }
  return { toolsets: [...new Set(parts)] as Toolset[] };
}

// The MCP endpoint's own protected-resource document (RFC 9728 path-inserted
// form). Its `resource` is "<api>/mcp", a spelling a client sends back
// unchanged; the API's root document names the bare origin, which clients
// re-serialise with a trailing slash (oauth.ts: oauthResourceAudiences).
const resourceMetadata = () => `${discoveryApiUrl()}/.well-known/oauth-protected-resource/mcp`;

/**
 * The scopes the app tools need when the request's URL names the opt-in apps
 * toolset (`?toolsets=apps` or `all`): `apps:read`, and `apps:write` when a
 * group with app changes (write, manage) or app_exec (exec) is granted. None otherwise, or when
 * either parameter is not valid (that request is a 400 once signed in).
 */
export function appScopesFor(url: URL): string[] {
  const areas = hostedToolsets(url);
  const groups = hostedPermissions(url);
  if (areas.error || groups.error || !areas.toolsets?.includes('apps')) return [];
  const granted = groups.permissions ?? ['read', 'exec', 'write'];
  return ['apps:read', ...(granted.some((g) => g === 'exec' || g === 'write' || g === 'manage') ? ['apps:write'] : [])];
}

/**
 * The 401 challenge an MCP client starts OAuth from. `scope` names what the
 * default tool groups need plus `offline_access` (oauth.ts: MCP_OAUTH_SCOPES),
 * so a connector gets a refresh token and outlives its 15-minute access token,
 * plus the apps scopes when the URL asks for the apps toolset (appScopesFor).
 */
export function mcpChallenge(url?: URL): string {
  const scopes = [...MCP_OAUTH_SCOPES, ...(url ? appScopesFor(url) : [])];
  return `Bearer resource_metadata="${resourceMetadata()}", scope="${scopes.join(' ')}"`;
}

function unauthorized(url?: URL): Response {
  return Response.json(
    { error: 'unauthorized', code: 'unauthorized' },
    {
      status: 401,
      headers: {
        'www-authenticate': mcpChallenge(url),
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
  if (!auth) return unauthorized(new URL(request.url));

  const token = authorization?.replace(/^Bearer\s+/i, '').trim();
  if (!token) return unauthorized(new URL(request.url));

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

  const requestUrl = new URL(request.url);
  const groups = hostedPermissions(requestUrl);
  if (groups.error) return Response.json({ error: groups.error, code: 'invalid_permissions' }, { status: 400 });
  const lean = mcpHostedLeanDefaultEnabled(auth.orgId)
    ? leanToolsets(browsersEnabled(auth.orgId ?? '', auth.role === 'admin'))
    : undefined;
  const areas = hostedToolsets(requestUrl, lean);
  if (areas.error) return Response.json({ error: areas.error, code: 'invalid_toolsets' }, { status: 400 });
  // A combination with no tool (e.g. ?permissions=write&toolsets=runners) would build a server that
  // answers tools/list with Method not found; say why instead.
  if (!registersAnyTool(groups.permissions, areas.toolsets)) {
    return Response.json({
      error: 'these permissions and toolsets register no tool: add a group or a toolset',
      code: 'no_tools',
    }, { status: 400 });
  }

  // The tools call this control plane back at its own public URL. Unset, a
  // production control plane (TLS ends in front of it, so the request reads
  // http://) uses https://<the request's Host>, as its install commands do; a
  // self-hosted one also runs with PT_PRODUCTION=1 and must never be sent to
  // the hosted API.
  const apiUrl = process.env.PT_PRODUCTION === '1'
    ? publicApiUrlForHost(requestUrl.host)
    : publicApiUrl(requestUrl.origin);
  const client = new Platinum({ apiUrl, token, fetch: mcpFetch() });
  const server = buildServer(client, { browserPool: hostedBrowserPool, permissions: groups.permissions, toolsets: areas.toolsets });
  const transport = newMcpTransport();

  await server.connect(transport);
  return transport.handleRequest(request);
}
