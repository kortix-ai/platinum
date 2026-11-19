// Keep API rewrites and web observation exclusions together: the control plane
// already records these requests, so the web must not report them a second time.
const API_PREFIXES = ['/api', '/internal', '/v1'];
const API_PATHS = ['/openapi.json', '/mcp', '/status', '/status.json', '/telemetry/user-agent'];
// The control plane serves a top-level guide's raw file (/docs/<slug>.md, server.ts). It has no route for a
// nested one (/docs/sdk/daytona.md, /docs/compare/<page>.md): those were proxied and came back 404 on prod
// (2026-11-17), so every compare page had no .md twin for answer engines or the GEO judge. Nested pages are
// served by the web's own /md/<path> route, which renders any published page.
const API_MARKDOWN_DOCS = /^\/docs\/[a-zA-Z0-9_-]+\.md$/;

export function isApiProxyPath(pathname: string): boolean {
  // These filesystem routes win before Next's API rewrites; they never reach
  // the control plane, so the web must retain their observations.
  if (pathname === '/api/chat' || pathname === '/api/chat/' ||
      pathname === '/api/search' || pathname === '/api/search/') return false;
  for (const prefix of API_PREFIXES) {
    if (pathname.startsWith(prefix) && (pathname.length === prefix.length || pathname[prefix.length] === '/')) return true;
  }
  return API_PATHS.includes(pathname) || API_MARKDOWN_DOCS.test(pathname);
}

export function apiRewrites(apiOrigin: string) {
  return [
    ...API_PREFIXES.map((prefix) => ({ source: `${prefix}/:path*`, destination: `${apiOrigin}${prefix}/:path*` })),
    // The MCP transport and live status run on the control plane; discovery
    // metadata and HTML documentation remain web routes.
    ...API_PATHS.map((path) => ({ source: path, destination: `${apiOrigin}${path}` })),
    // A top-level guide's raw .md comes from the control plane.
    { source: '/docs/:slug([a-zA-Z0-9_-]+\\.md)', destination: `${apiOrigin}/docs/:slug` },
    // A nested guide's .md is the web's /md route (the control plane has none). One rule per depth, so each
    // segment is a plain parameter and no slash is ever encoded into the destination.
    { source: '/docs/:d1([a-zA-Z0-9_-]+)/:name([a-zA-Z0-9_-]+)\\.md', destination: '/md/:d1/:name' },
    { source: '/docs/:d1([a-zA-Z0-9_-]+)/:d2([a-zA-Z0-9_-]+)/:name([a-zA-Z0-9_-]+)\\.md', destination: '/md/:d1/:d2/:name' },
  ];
}
