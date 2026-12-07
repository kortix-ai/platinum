// Auto-generate the OpenAPI 3.1 spec from Hono's live route table (app.routes).
// Paths, methods, params and auth are 100% live-derived and can never drift.
// The ONLY hand-authored layer is SUMMARIES — cosmetic display names keyed by
// "METHOD path". A key that stops matching a live route is simply unused (the
// operation falls back to its generic "METHOD /path" summary), so drift there
// degrades gracefully instead of lying. Written once at boot (server.ts) to
// apps/api/openapi.json and served at GET /openapi.json. NOT computed per request.
//
// Scope: paths/methods/path-params/auth are live-derived. Request/response body
// schemas and query params come from ./registry (keyed "METHOD path", same
// graceful-degradation contract as SUMMARIES) — a static overlay, so this stays
// DB-free and needs no @hono/zod-openapi route migration.
import type { Hono } from 'hono';
import {
  COMPONENTS,
  REQUEST_BODIES,
  REQUEST_MEDIA_TYPES,
  RESPONSE_MEDIA_TYPES,
  RESPONSES,
  QUERY_PARAMS,
  HEADER_PARAMS,
  WILDCARD_OPERATIONS,
} from './registry';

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
  'POST /v1/inference/chat/completions': 'Create a chat completion (OpenAI-compatible)',
  'GET /v1/inference/models':             'List models, with prices and capabilities',
  'GET /v1/inference/usage':              'Inference usage: tokens, requests and cost',
  'GET /v1/billing/events':               'Every charge, oldest first, on a resumable cursor (sandboxes and stored resources)',
  'POST /v1/browsers/{id}/captcha/solve':  'Solve the CAPTCHAs open in a browser now (billed per success)',
  'GET /v1/browsers/{id}/captcha':         'A browser\'s CAPTCHA solves, passes and spend',
  'POST /v1/browser-captcha/solves':       'A browser\'s own agent asks for a solve (per-browser token, not an API key)',
  'GET /v1/browser-captcha/solves/{id}':   'A browser\'s own agent follows a solve (per-browser token)',
  'POST /v1/browser-captcha/events':       'A browser\'s own agent reports what it met (per-browser token)',
  'POST /v1/browser-captcha/exit':         'A browser\'s own agent asks for another exit when a site keeps rejecting it (per-browser token)',
  'GET /v1/browsers/{id}/recordings':        'List a browser\'s session recordings',
  'GET /v1/browsers/{id}/recordings/{rid}':  'Get a session recording, with a URL to its MP4',
  'DELETE /v1/browsers/{id}/recordings/{rid}': 'Delete a session recording',
  'GET /v1/billing/volume-usage':         'Stored-resource usage: volumes, scratch disks, Worker storage, mount image pins',
  'POST /v1/sandboxes/{id}/exec':          'Run a command (argv, no shell)',
  'GET /v1/sandboxes/{id}/network/blocked': 'List the egress the network policy denied (in-memory, per sandbox)',
  'POST /v1/sandboxes/{id}/run-code':      'Run a code snippet (python | bash | node | sh)',
  'POST /v1/sandboxes/{id}/processes':                  'Start a managed process (outlives the request)',
  'GET /v1/sandboxes/{id}/processes':                   'List managed processes (incl. recently exited)',
  'GET /v1/sandboxes/{id}/processes/{handle}':          'Get one managed process (?wait_ms= to block until exit)',
  'GET /v1/sandboxes/{id}/processes/{handle}/logs':     'Read process output by absolute offset',
  'POST /v1/sandboxes/{id}/processes/{handle}/stdin':   'Write to a process’s stdin (or close it)',
  'POST /v1/sandboxes/{id}/processes/{handle}/signal':  'Signal a process (group by default)',
  'POST /v1/sandboxes/{id}/processes/{handle}/resize':  'Resize a PTY process’s window',
  'DELETE /v1/sandboxes/{id}/processes/{handle}':       'Kill a process (record retained)',
  'GET /v1/sandboxes/{id}/processes/{handle}/stream':   'Stream process output (SSE)',
  'GET /v1/sandboxes/{id}/events':         'What happened to a sandbox (failed starts, retries, disk pressure), newest first',
  'GET /v1/sandboxes/{id}/terminal':       'Interactive terminal (WebSocket PTY)',
  'GET /v1/sandboxes/{id}/files':          'Download a file (raw bytes)',
  'GET /v1/browsers/{id}/downloads':             'List what the browser\'s pages downloaded',
  'GET /v1/browsers/{id}/downloads/{name}':      'Read one download, whole (raw bytes)',
  'DELETE /v1/browsers/{id}/downloads/{name}':   'Delete one download',
  'GET /v1/browsers/{id}/uploads':               'List the files put into the browser for upload',
  'POST /v1/browsers/{id}/uploads':              'Put a file into the browser, for a page to upload',
  'DELETE /v1/browsers/{id}/uploads/{name}':     'Delete one upload',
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
  'GET /v1/referrals':                     'Your referral code, links, terms, stats, referred accounts and payouts (session only)',
  'POST /v1/referrals/payouts':            'Request a payout of your whole available referral balance (PayPal, bank or credits)',
  'POST /v1/referrals/hit':                'Count one landing on a referral link (public)',
};

function operationId(method: string, path: string): string {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  const base = camel || 'root';
  return method.toLowerCase() + base.charAt(0).toUpperCase() + base.slice(1);
}

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS +
 * non-API static routes). `hidden` is a list of path prefixes to OMIT entirely —
 * used to keep flag-disabled feature namespaces (e.g. /v1/apps when
 * flags.apps_enabled is off) out of the spec + generated SDKs, so a disabled
 * feature is invisible, not just 404. Prefixes come from the caller (server.ts),
 * which owns the flags, so this module stays DB-free. */
export function liveOps(app: Hono<any>, hidden: string[] = []): LiveOp[] {
  const seen = new Set<string>();
  const out: LiveOp[] = [];
  for (const r of (app as any).routes as Array<{ method: string; path: string }>) {
    const method = r.method.toUpperCase();
    if (method === 'ALL') {
      // A wildcard handler serving operations the registry names.
      for (const op of WILDCARD_OPERATIONS[toOpenApiPath(r.path).path] ?? []) {
        const [m, p] = op.split(' ');
        if (seen.has(op) || hidden.some((h) => p === h || p.startsWith(h + '/'))) continue;
        seen.add(op);
        out.push({ method: m, path: p, params: [] });
      }
      continue;
    }
    if (!HTTP_METHODS.has(method)) continue;
    const { path, params } = toOpenApiPath(r.path);
    if (!isApiRoute(path)) continue;
    if (hidden.some((p) => path === p || path.startsWith(p + '/'))) continue;
    const key = `${method} ${path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ method, path, params });
  }
  return out;
}

export function generateOpenApi(app: Hono<any>, hidden: string[] = []): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, path, params } of liveOps(app, hidden)) {
    const m = method.toLowerCase();
    const key = `${method} ${path}`;
    const secured = path.startsWith('/v1') || path.startsWith('/internal');
    const pathParams = params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    const parameters = [...pathParams, ...(QUERY_PARAMS[key] ?? []), ...(HEADER_PARAMS[key] ?? [])];
    const reqBody = REQUEST_BODIES[key];
    // Responses: typed from the registry when present, else the generic 200.
    const registered = RESPONSES[key];
    const responses: Record<string, unknown> = {};
    if (registered) {
      for (const [status, schema] of Object.entries(registered)) {
        const mediaType = RESPONSE_MEDIA_TYPES[key]?.[status] ?? 'application/json';
        responses[status] = { description: 'OK', content: { [mediaType]: { schema } } };
      }
    } else {
      responses['200'] = { description: 'OK' };
    }
    if (secured) responses['401'] = { description: 'Unauthorized' };
    (paths[path] ??= {})[m] = {
      tags: [tagFor(path)],
      summary: SUMMARIES[key] ?? key,
      operationId: operationId(method, path),
      ...(parameters.length ? { parameters } : {}),
      ...(reqBody ? { requestBody: { content: { [REQUEST_MEDIA_TYPES[key] ?? 'application/json']: { schema: reqBody } } } } : {}),
      ...(secured ? { security: [{ bearerAuth: [] }] } : {}),
      responses,
    };
  }
  const sortedPaths: Record<string, Record<string, unknown>> = {};
  for (const p of Object.keys(paths).sort()) sortedPaths[p] = paths[p];
  return {
    openapi: '3.1.0',
    info: INFO,
    servers: SERVERS,
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
      schemas: COMPONENTS,
    },
    paths: sortedPaths,
  };
}

/** Every operation the app serves (for tests / diagnostics). */
export function routeCoverage(app: Hono<any>) {
  const live = liveOps(app);
  return { total: live.length, operations: live.map((o) => `${o.method} ${o.path}`).sort() };
}
