// Keep API rewrites and web observation exclusions together: the control plane
// already records these requests, so the web must not report them a second time.
const API_PREFIXES = ['/api', '/internal', '/v1'];
const API_PATHS = ['/openapi.json', '/mcp', '/status', '/status.json', '/telemetry/user-agent'];
// Every guide's .md twin is served by the web's own /md/<path> route, which renders any published page at build.
// Nested twins never had a control-plane route (they 404'd on prod, 2026-11-17). Top-level twins were proxied to
// the control plane's raw files until 2026-11-19, when Cloudflare in front of api.platinum.dev was found answering
// 403 to ClaudeBot and PerplexityBot on every cache miss (/docs/regions.md, /docs/billing.md, ...): the crawlers
// that build Claude's and Perplexity's indexes could not read the twins answer engines are pointed at. The web route
// answers them 200, and a new guide's twin now ships with the web deploy instead of waiting for a control-plane one.

export function isApiProxyPath(pathname: string): boolean {
  // These filesystem routes win before Next's API rewrites; they never reach
  // the control plane, so the web must retain their observations.
  if (pathname === '/api/chat' || pathname === '/api/chat/' ||
      pathname === '/api/search' || pathname === '/api/search/') return false;
  for (const prefix of API_PREFIXES) {
    if (pathname.startsWith(prefix) && (pathname.length === prefix.length || pathname[prefix.length] === '/')) return true;
  }
  return API_PATHS.includes(pathname);
}

export function apiRewrites(apiOrigin: string) {
  return [
    ...API_PREFIXES.map((prefix) => ({ source: `${prefix}/:path*`, destination: `${apiOrigin}${prefix}/:path*` })),
    // The MCP transport and live status run on the control plane; discovery
    // metadata and HTML documentation remain web routes.
    ...API_PATHS.map((path) => ({ source: path, destination: `${apiOrigin}${path}` })),
    // A guide's .md twin is the web's /md route, at every depth. One rule per depth, so each segment is a plain
    // parameter and no slash is ever encoded into the destination.
    { source: '/docs/:name([a-zA-Z0-9_-]+)\\.md', destination: '/md/:name' },
    { source: '/docs/:d1([a-zA-Z0-9_-]+)/:name([a-zA-Z0-9_-]+)\\.md', destination: '/md/:d1/:name' },
    { source: '/docs/:d1([a-zA-Z0-9_-]+)/:d2([a-zA-Z0-9_-]+)/:name([a-zA-Z0-9_-]+)\\.md', destination: '/md/:d1/:d2/:name' },
  ];
}
