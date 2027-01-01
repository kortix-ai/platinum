import type { Context, Next } from 'hono';

// Dashboard CORS allowlist, in its own module so BOTH the Hono CORS middleware
// and the pre-auth gate (which answers before Hono ever runs) can read the same
// list. A 429 returned without these headers is an opaque "failed to fetch" in
// the browser, i.e. the dashboard looks dead during exactly the incident the
// gate exists to survive.
//
// EXPLICIT allowlist via PT_DASHBOARD_ORIGINS — never trust the cookie domain
// alone, because *.sbx.<your-domain> is a sandbox preview URL serving untrusted
// user code. Origins are matched verbatim (scheme + host + optional :port).
// Read LAZILY on first use, not at module load.
//
// Capturing at import time makes the allowlist depend on whether the
// environment was populated before this module happened to be imported. When it
// is not, the list is permanently empty and every 429 loses its CORS headers —
// which the browser reports as an opaque "failed to fetch", i.e. the dashboard
// looks dead during exactly the incident this gate exists to survive. Memoized,
// so the hot path stays an array lookup.
let originsMemo: string[] | null = null;

/**
 * The public site's own origins, allowed to CALL the API from a browser.
 *
 * `PT_DASHBOARD_ORIGINS` is empty unless someone sets it, and the dashboard
 * itself never needed CORS: it reaches the API through Next's same-origin
 * rewrites. A browser SDK, a docs snippet, or `fetch('https://api.platinum.dev
 * /v1/...')` straight from platinum.dev does need it, and got no
 * `access-control-allow-origin` at all (audit 2026-10-23).
 *
 * These are OUR origins — same trust level as the cookie domain — so they are
 * defaults, not wildcards. Self-host sets `PT_SITE_ORIGINS` (comma-separated)
 * and can drop the platinum.dev pair by setting it explicitly.
 */
function siteOrigins(): string[] {
  const configured = (process.env.PT_SITE_ORIGINS ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (configured.length) return configured;
  if (process.env.PT_PRODUCTION !== '1') return [];
  return ['https://platinum.dev', 'https://www.platinum.dev'];
}

function origins(): string[] {
  if (originsMemo === null) {
    const dashboard = (process.env.PT_DASHBOARD_ORIGINS ?? '')
      .split(',').map((s) => s.trim()).filter(Boolean);
    originsMemo = [...new Set([...siteOrigins(), ...dashboard])];
  }
  return originsMemo;
}

/** Test-only: forget the memo so a suite can set PT_DASHBOARD_ORIGINS and re-read it. */
export function __resetDashboardOriginsForTests(): void { originsMemo = null; }

/**
 * The configured allowlist. A getter rather than a const so callers cannot
 * capture an empty array before the environment is loaded.
 */
export function dashboardOrigins(): string[] { return origins(); }

export function isDashboardOrigin(origin: string): boolean {
  const list = origins();
  if (!list.length) return false;
  return list.includes(origin);
}

/**
 * The CORS headers a dashboard origin gets on every answer, 429s included.
 *
 * A browser only lets script read the safelisted response headers unless the
 * rest are exposed: without this, a cross-origin volume read cannot see
 * X-Pt-Content-Length or X-Pt-Commit, so the SDK cannot tell a short body from
 * a whole one or resume at the same commit, and a 429's Retry-After reads as
 * null. The SDK's resume is a Range request, so Range must pass the preflight.
 */
const CORS_ALLOW_HEADERS = 'Authorization, Content-Type, Range, Idempotency-Key, X-Pt-Block-Codec';
const CORS_EXPOSE_HEADERS = [
  'X-Pt-Commit', 'X-Pt-Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag',
  'Retry-After', 'X-Pt-Eof', 'X-Total-Bytes',
].join(', ');

/** The CORS response headers for `origin`, or null when it is not a dashboard origin. */
export function dashboardCorsHeaders(origin: string | null | undefined): Record<string, string> | null {
  if (!origin || !isDashboardOrigin(origin)) return null;
  return {
    'access-control-allow-origin': origin,
    'vary': 'Origin',
    'access-control-allow-credentials': 'true',
    'access-control-expose-headers': CORS_EXPOSE_HEADERS,
  };
}

const PREFLIGHT = {
  'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': CORS_ALLOW_HEADERS,
  'access-control-max-age': '86400',
};

/**
 * The dashboard CORS middleware. `isProxyHost` names the sandbox preview
 * hosts: their preflights and answers belong to the user's app and pass
 * through untouched.
 *
 * Both answers set the headers on the Response itself. Hono only merges
 * c.header() into responses it builds (c.json, c.body): a Response a handler
 * or middleware returns as-is (the 204 below, a streamed volume download)
 * would otherwise leave with no CORS headers and the browser would refuse it.
 */
export function dashboardCors(isProxyHost: (host: string) => unknown) {
  return async (c: Context, next: Next): Promise<Response | void> => {
    const proxied = !!isProxyHost(c.req.header('host') ?? '');
    const cors = dashboardCorsHeaders(c.req.header('origin'));
    if (c.req.method === 'OPTIONS' && !proxied) {
      return new Response(null, { status: 204, headers: cors ? { ...cors, ...PREFLIGHT } : undefined });
    }
    if (cors) for (const [k, v] of Object.entries({ ...cors, ...PREFLIGHT })) c.header(k, v);
    await next();
    if (!cors || proxied || c.res.headers.has('access-control-allow-origin')) return;
    try {
      for (const [k, v] of Object.entries(cors)) c.res.headers.set(k, v);
    } catch {
      // A fetch() Response's headers are immutable: rewrap it once. Same body stream.
      const res = new Response(c.res.body, c.res);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      c.res = res;
    }
  };
}
