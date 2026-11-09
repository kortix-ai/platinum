// Keep API rewrites and web observation exclusions together: the control plane
// already records these requests, so the web must not report them a second time.
const API_PREFIXES = ['/api', '/internal', '/v1'];
const API_PATHS = ['/openapi.json', '/mcp', '/status', '/status.json', '/telemetry/user-agent'];
const API_MARKDOWN_DOCS = /^\/docs\/.+\.md$/;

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
    // Only .md documentation is proxied, including nested markdown slugs.
    { source: '/docs/:slug(.+\\.md)', destination: `${apiOrigin}/docs/:slug` },
  ];
}
