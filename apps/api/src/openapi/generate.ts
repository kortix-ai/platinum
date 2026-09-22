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
  'POST /v1/volumes/{id}/files/uploads':                                  'Start a resumable multipart upload (JuiceFS)',
  'GET /v1/volumes/{id}/files/uploads':                                   'List multipart uploads (JuiceFS)',
  'GET /v1/volumes/{id}/files/uploads/{uploadId}':                        'Get a multipart upload and its received parts',
  'PUT /v1/volumes/{id}/files/uploads/{uploadId}/parts/{partNumber}':     'Upload one part',
  'POST /v1/volumes/{id}/files/uploads/{uploadId}/complete':              'Complete a multipart upload',
  'DELETE /v1/volumes/{id}/files/uploads/{uploadId}':                     'Abort a multipart upload',
  'POST /v1/sandboxes/{id}/exec':          'Run a command (argv, no shell)',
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
  'GET /v1/volumes/limits':                'Volume capacity policy for this org (GiB)',
  'POST /v1/volumes/{id}/barriers':        'Take a durability barrier (verifies, never flushes; blocks no writer)',
  'GET /v1/volumes/{id}/barriers/{barrierId}': 'Read one barrier receipt (?wait_ms= up to 5000)',
  'GET /v1/volumes/{id}/sync':             'Durability class, per-attachment write state, last proven receipt',
};

function operationId(method: string, path: string): string {
  const words = path.replace(/[{}]/g, '').split('/').filter(Boolean);
  const camel = words.map((w, i) => (i === 0 ? w : w.charAt(0).toUpperCase() + w.slice(1))).join('').replace(/[^a-zA-Z0-9]/g, '');
  const base = camel || 'root';
  return method.toLowerCase() + base.charAt(0).toUpperCase() + base.slice(1);
}

/** Deduped list of real HTTP operations the app serves (skips ALL/HEAD/OPTIONS +
 * non-API static routes). `hidden` is a list of path prefixes to OMIT entirely —
 * used to keep flag-disabled feature namespaces (e.g. /v1/volumes when
 * flags.volumes_enabled is off) out of the spec + generated SDKs, so a disabled
 * feature is invisible, not just 404. Prefixes come from the caller (server.ts),
 * which owns the flags, so this module stays DB-free. */
export function liveOps(app: Hono<any>, hidden: string[] = []): LiveOp[] {
  const seen = new Set<string>();
  const out: LiveOp[] = [];
  for (const r of (app as any).routes as Array<{ method: string; path: string }>) {
    const method = r.method.toUpperCase();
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

export interface OpenApiFeatureOptions {
  /** Global rollout gate. Per-org authorization is still enforced at runtime. */
  sharedVolumes?: boolean;
  /** JuiceFS is independently dark-launched; its async operations must not
   * appear in a contract merely because object-FUSE Shared Volumes are on. */
  juicefsVolumes?: boolean;
  /** Git workspaces are independently capability-gated even when JuiceFS
   * volumes are advertised. A dark launch must remain undiscoverable. */
  juicefsGitWorkspaces?: boolean;
}

// `sharedVolumes` is the legacy object-FUSE beta; JuiceFS is deliberately
// independent. Preserve the old `{ sharedVolumes: false }` call site's local
// only behavior, while allowing the server's explicit
// `{ sharedVolumes: false, juicefsVolumes: true }` state to advertise JuiceFS
// rather than accidentally erasing its `type: shared` contract.
function featureState(features: OpenApiFeatureOptions) {
  const objectFuse = features.sharedVolumes !== false;
  const juicefs = features.juicefsVolumes === true
    || (features.sharedVolumes !== false && features.juicefsVolumes !== false);
  // Preserve the long-standing standalone generator default (all registered
  // components) for tooling/tests that do not model runtime flags. The server
  // always supplies its explicit flag, where false hides the entire namespace.
  const git = juicefs && features.juicefsGitWorkspaces !== false;
  return { objectFuse, juicefs, git };
}

function requestBodyFor(key: string, features: OpenApiFeatureOptions): Record<string, unknown> | undefined {
  const registered = REQUEST_BODIES[key];
  if (!registered) return registered;
  const { objectFuse, juicefs } = featureState(features);
  if (objectFuse && juicefs) return registered;
  // The Local product remains public under the master volumes gate. Object-FUSE
  // and JuiceFS are independently filtered, so the mixed endpoint only
  // advertises a Shared shape if at least one driver is enabled.
  const body = structuredClone(registered) as any;
  if (key === 'POST /v1/volumes') {
    body.properties.type.enum = objectFuse || juicefs ? ['local', 'shared'] : ['local'];
    body.properties.driver.enum = ['local', ...(objectFuse ? ['object_fuse'] : []), ...(juicefs ? ['juicefs'] : [])];
    if (!juicefs) delete body.properties.inode_quota;
  } else if (key === 'POST /v1/volumes/{id}/attach' && !objectFuse && !juicefs) {
    delete body.properties.subpath;
    delete body.properties.mode;
  } else if (key === 'POST /v1/volumes/{id}/detach' && !objectFuse && !juicefs) {
    // Local detach uses the volume's compatibility projection and accepts no
    // required selector body. Retain the object so generated clients can still
    // send `{}` without inheriting Shared's sandbox/mount selector contract.
    body.properties = {};
  } else if (key === 'POST /v1/sandboxes' && !objectFuse && !juicefs) {
    const item = body.properties?.volumes?.items;
    if (item?.properties?.sub_path) item.properties.sub_path = { type: 'string', enum: [''], default: '' };
    if (item?.properties?.read_only) item.properties.read_only = { type: 'boolean', enum: [false], default: false };
  }
  return body;
}

function componentsFor(features: OpenApiFeatureOptions): Record<string, unknown> {
  const { objectFuse, juicefs, git } = featureState(features);
  if (objectFuse && juicefs && git) return COMPONENTS;
  const schemas = structuredClone(COMPONENTS) as any;
  if (!objectFuse && !juicefs) {
    const request = schemas.VolumeAttachmentRequest;
    if (request?.properties?.sub_path) request.properties.sub_path = { type: 'string', enum: [''], default: '', description: 'Local Volumes do not support subpaths.' };
    if (request?.properties?.read_only) request.properties.read_only = { type: 'boolean', enum: [false], default: false, description: 'Local Volumes are read/write.' };
  }
  const drivers = ['local', ...(objectFuse ? ['object_fuse'] : []), ...(juicefs ? ['juicefs'] : [])];
  for (const schemaName of ['Volume', 'VolumeAttachment', 'SandboxVolumeAttachment', 'VolumeSnapshot', 'VolumeCreateResponse']) {
    const driver = schemas[schemaName]?.properties?.driver;
    if (driver?.enum) driver.enum = driver.enum.filter((value: unknown) => drivers.includes(value as string) || value === null);
  }
  if (!juicefs) {
    for (const schemaName of ['JuicefsVolumeOperation', 'JuicefsVolumeCreateResponse', 'JuicefsCheckpointResponse', 'JuicefsRestoreForkResponse']) {
      delete schemas[schemaName];
    }
    // These values are meaningful only for JuiceFS and should not lead a
    // client to discover a dark-launched product from the generic Volume
    // projection.
    for (const property of ['inode_quota', 'usage_inodes', 'usage_drift_bytes', 'usage_drift_inodes', 'usage_reconciled_at', 'generation', 'write_locked']) {
      delete schemas.Volume?.properties?.[property];
    }
    for (const property of ['logical_bytes', 'inode_count', 'source_generation', 'restore_volume_id', 'retention_until']) {
      delete schemas.VolumeSnapshot?.properties?.[property];
    }
  }
  if (!git) {
    for (const schemaName of [
      'JuicefsGitOperation', 'JuicefsGitProject', 'JuicefsGitWorkspace',
      'JuicefsGitCheckpoint', 'JuicefsGitMerge', 'JuicefsGitWorkspaceCreateResponse',
      'JuicefsGitCheckpointCreateResponse', 'JuicefsGitRestoreResponse',
      'JuicefsGitWorkspaceDeleteResponse', 'JuicefsGitMergeResponse', 'JuicefsGitProjectUsageResponse', 'JuicefsGitProjectDeleteResponse',
      'JuicefsGitReadPending', 'JuicefsGitRead',
    ]) delete schemas[schemaName];
  }
  return schemas;
}

function responseSchemaFor(schema: Record<string, unknown>, features: OpenApiFeatureOptions): Record<string, unknown> | undefined {
  const state = featureState(features);
  if (state.juicefs && state.git) return schema;
  const copy = structuredClone(schema) as Record<string, unknown>;
  const refName = typeof copy.$ref === 'string' ? copy.$ref.split('/').at(-1) : undefined;
  if (refName?.startsWith('JuicefsGit')) return undefined;
  if (refName?.startsWith('Juicefs')) return undefined;
  if (Array.isArray(copy.oneOf)) {
    const oneOf = copy.oneOf
      .map((item) => responseSchemaFor(item as Record<string, unknown>, features))
      .filter((item): item is Record<string, unknown> => item !== undefined);
    if (!oneOf.length) return undefined;
    copy.oneOf = oneOf;
  }
  return copy;
}

function responsesFor(key: string, features: OpenApiFeatureOptions): Record<string, Record<string, unknown>> | undefined {
  const registered = RESPONSES[key];
  if (!registered) return undefined;
  const responses: Record<string, Record<string, unknown>> = {};
  for (const [status, schema] of Object.entries(registered)) {
    const filtered = responseSchemaFor(schema, features);
    if (filtered) responses[status] = filtered;
  }
  return responses;
}

export function generateOpenApi(app: Hono<any>, hidden: string[] = [], features: OpenApiFeatureOptions = {}): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const { method, path, params } of liveOps(app, hidden)) {
    const m = method.toLowerCase();
    const key = `${method} ${path}`;
    const secured = path.startsWith('/v1') || path.startsWith('/internal');
    const pathParams = params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } }));
    const parameters = [...pathParams, ...(QUERY_PARAMS[key] ?? []), ...(HEADER_PARAMS[key] ?? [])];
    const reqBody = requestBodyFor(key, features);
    // Responses: typed from the registry when present, else the generic 200.
    const registered = responsesFor(key, features);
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
      schemas: componentsFor(features),
    },
    paths: sortedPaths,
  };
}

/** Every operation the app serves (for tests / diagnostics). */
export function routeCoverage(app: Hono<any>) {
  const live = liveOps(app);
  return { total: live.length, operations: live.map((o) => `${o.method} ${o.path}`).sort() };
}
