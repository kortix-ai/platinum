// Auto-generate the OpenAPI 3.1 spec from Hono's live route table (app.routes).
// Paths, methods, params and auth are 100% live-derived and can never drift —
// the old hand-authored overlay.json is gone. The ONLY remaining layer is
// SUMMARIES — cosmetic display names keyed by "METHOD path". A key that stops
// matching a live route is simply unused (the operation falls back to its
// generic "METHOD /path" summary), so drift there degrades gracefully instead
// of lying. Written once at DEPLOY (the boot writer in server.ts) to
// apps/api/openapi.json and served as that static file at GET /openapi.json —
// NOT computed per request.
//
// Scope: documents every route (path, method, path params, auth) but NOT request/
// response body schemas — those aren't wired to the routes today (routes validate
// with inline zod `.parse()`, not @hono/zod-openapi). Adding body schemas would
// require migrating routes to @hono/zod-openapi (a separate, larger change).
import type { Hono } from 'hono';

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

const INFO = {
  title: 'Platinum API',
  version: '0.1.0',
  description: 'Sandbox cloud for AI agents — Cloud Hypervisor microVMs on bare metal. E2B-SDK drop-in compatible.',
};
const SERVERS = [
  { url: process.env.PT_API_URL || 'https://api.platinum.dev', description: 'Production' },
  { url: 'http://127.0.0.1:3000', description: 'Local' },
];

type LiveOp = { method: string; path: string; params: string[] };

// Hono ':id' -> '{id}' (incl. a regex constraint `:name{re}` -> {name}); '*' -> '{path}'.
function toOpenApiPath(honoPath: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = honoPath.split('/').map((seg) => {
    if (seg.startsWith(':')) { const name = seg.slice(1).split('{')[0].replace(/[?*]/g, ''); params.push(name); return `{${name}}`; }
    if (seg === '*') { params.push('path'); return '{path}'; }
    return seg;
  }).join('/');
  return { path: path || '/', params };
}

// Static assets / docs / well-known are served by the same Hono app but aren't API
// operations — keep them out of the client-facing spec.
function isApiRoute(path: string): boolean {
  if (/\.(sh|png|jpe?g|ico|txt|md|css|js|map|woff2?|svg)$/i.test(path)) return false;
  if (/^\/(docs|\.well-known|_admin|dashboard|assets|static|public)(\/|$)/.test(path)) return false;
  return true;
}

function tagFor(path: string): string {
  if (path.startsWith('/internal')) return 'internal';
  // Guest file ops are a product surface of their own (the docs pair them with
  // the exec-files guide) — carve them out of the 40+-operation sandboxes tag.
  if (/^\/v1\/sandboxes\/\{id\}\/files(\/|$)/.test(path)) return 'files';
  const m = path.match(/^\/v1\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : 'ops';
}

// Display-name overlay, keyed "METHOD path" (OpenAPI-style path). Cosmetic
// only: an entry whose route disappears silently falls back to the generic
// "METHOD /path" summary, so this can go stale but never wrong. Only routes
// whose behavior has been verified end-to-end get an entry.
const SUMMARIES: Record<string, string> = {
  'POST /v1/sandboxes/{id}/exec':          'Run a command (argv, no shell)',
  'POST /v1/sandboxes/{id}/run-code':      'Run a code snippet (python | bash | node | sh)',
  'GET /v1/sandboxes/{id}/terminal':       'Interactive terminal (WebSocket PTY)',
  'GET /v1/sandboxes/{id}/files':          'Download a file (raw bytes)',
  'PUT /v1/sandboxes/{id}/files':          'Upload a file (raw body, ?path= & ?mode=)',
  'DELETE /v1/sandboxes/{id}/files':       'Delete a file or directory (?recurse=true)',
  'GET /v1/sandboxes/{id}/files/stat':     'Stat a path (size, mode, mtime)',
  'GET /v1/sandboxes/{id}/files/list':     'List a directory',
  'POST /v1/sandboxes/{id}/files/mkdir':   'Create a directory (recursive, ?path= & ?mode=)',
  'GET /v1/sandboxes/{id}/files/find':     'Find files by name glob',
  'GET /v1/sandboxes/{id}/files/grep':     'Search file contents (recursive grep)',
  'POST /v1/sandboxes/{id}/files/replace': 'Find-and-replace across files (sed -E)',
  'GET /v1/sandboxes/{id}/files/watch':    'Watch a directory for changes (SSE)',
  'GET /v1/audit':                         'Org audit log (owner/admin; filters + pagination)',
};

function operationId(method: string, path: string): string {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  const base = camel || 'root';
  return method.toLowerCase() + base.charAt(0).toUpperCase() + base.slice(1);
}

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS + non-API static routes). */
export function liveOps(app: Hono<any>): LiveOp[] {
  const seen = new Set<string>();
  const out: LiveOp[] = [];
  for (const r of (app as any).routes as Array<{ method: string; path: string }>) {
    const method = r.method.toUpperCase();
    if (!HTTP_METHODS.has(method)) continue;
    const { path, params } = toOpenApiPath(r.path);
    if (!isApiRoute(path)) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path, params });
  }
  return out;
}

export function generateOpenApi(app: Hono<any>): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, path, params } of liveOps(app)) {
    const m = method.toLowerCase();
    const secured = path.startsWith('/v1') || path.startsWith('/internal');
    (paths[path] ??= {})[m] = {
      tags: [tagFor(path)],
      summary: SUMMARIES[`${method} ${path}`] ?? `${method} ${path}`,
      operationId: operationId(method, path),
      ...(params.length ? { parameters: params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })) } : {}),
      ...(secured ? { security: [{ bearerAuth: [] }] } : {}),
      responses: { '200': { description: 'OK' }, ...(secured ? { '401': { description: 'Unauthorized' } } : {}) },
    };
  }
  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const p of Object.keys(paths).sort()) sortedPaths[p] = paths[p];
  return {
    openapi: '3.1.0',
    info: INFO,
    servers: SERVERS,
    security: [{ bearerAuth: [] }],
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
    paths: sortedPaths,
  };
}

/** Every operation the app serves (for tests / diagnostics). */
export function routeCoverage(app: Hono<any>) {
  const live = liveOps(app);
  return { total: live.length, operations: live.map((o) => `${o.method} ${o.path}`).sort() };
}
