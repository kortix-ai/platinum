// The public volume API: 16 operations (PUBLIC_VOLUME_OPERATIONS).
//
// Half of them name what they do in one query parameter: a GET takes `view`
// (what to read), a POST takes `action` (what to do). Each value stands for
// one route that existed before (`serves`), and at ingress (server.ts) the
// request is turned into exactly that request, ahead of every middleware. So
// authentication, key scopes, the volume:<id> confinement, rate limits, spend
// gates, region routing, audit and idempotency see the route they always saw:
// there is one set of rules, and no second handler that could miss one.
//
// Every earlier route still answers as it did. Those the 16 replace, and the
// few that are no developer's business (the chunked upload protocol) are
// left out of the public reference and marked deprecated in the SDK spec.
//
// This table is also what the reference is generated from (openapi/volumes.ts).

export const PUBLIC_VOLUME_OPERATIONS = [
  'GET /v1/volumes',
  'POST /v1/volumes',
  'GET /v1/volumes/{v}',
  'PATCH /v1/volumes/{v}',
  'DELETE /v1/volumes/{v}',
  'POST /v1/volumes/{v}',
  'GET /v1/volumes/{v}/files',
  'POST /v1/volumes/{v}/files',
  'DELETE /v1/volumes/{v}/files',
  'GET /v1/volumes/{v}/files/content',
  'PUT /v1/volumes/{v}/files/content',
  'POST /v1/volumes/{v}/source',
  'POST /v1/volumes/s3-credentials',
  'GET /v1/sandboxes/{id}/volumes',
  'POST /v1/sandboxes/{id}/volumes/{mount}',
  'DELETE /v1/sandboxes/{id}/volumes/{mount}',
] as const;

/** Raising this needs a reason: a new capability is a view or an action first. */
export const MAX_PUBLIC_VOLUME_OPERATIONS = 16;

export type Choice = {
  /** The earlier route that answers, "METHOD path"; the operation itself for its default. */
  serves: string;
  summary: string;
};
export type Selector = {
  param: 'view' | 'action';
  /** The choice of a request without the parameter; null: it must be named. */
  default: string | null;
  choices: Record<string, Choice>;
};

const V = '/v1/volumes/{v}';
const MOUNT = '/v1/sandboxes/{id}/volumes/{mount}';

export const VOLUME_SELECTORS: Record<string, Selector> = {
  'GET /v1/volumes': { param: 'view', default: 'volumes', choices: {
    volumes: { serves: 'GET /v1/volumes', summary: 'The volumes of the organization' },
    limits: { serves: 'GET /v1/volumes/limits', summary: 'The organization\'s volume quotas and what it uses of them' },
  } },
  'POST /v1/volumes': { param: 'action', default: 'create', choices: {
    create: { serves: 'POST /v1/volumes', summary: 'Create a Drive or a Disk' },
    test_source: { serves: 'POST /v1/volumes/sources/test', summary: 'Test a bucket before a volume is made from it' },
  } },
  [`GET ${V}`]: { param: 'view', default: 'details', choices: {
    details: { serves: `GET ${V}`, summary: 'The volume: type, size, limits, usage, connected bucket' },
    usage: { serves: `GET ${V}/usage`, summary: 'What the volume holds now' },
    mounts: { serves: `GET ${V}/mounts`, summary: 'The sandboxes that mount it' },
    commits: { serves: `GET ${V}/commits`, summary: 'Saved versions, newest first' },
    commit: { serves: `GET ${V}/commits/{ref}`, summary: 'One saved version (ref: a commit id, a tag or head)' },
    tags: { serves: `GET ${V}/tags`, summary: 'Named versions' },
    diff: { serves: `GET ${V}/diff`, summary: 'What changed between two versions' },
    conflicts: { serves: `GET ${V}/conflicts`, summary: 'Conflict copies merges made, oldest first' },
    health: { serves: `GET ${V}/health`, summary: 'Why a volume is stuck or behind' },
    conversion: { serves: `GET ${V}/convert`, summary: 'The latest conversion between a Disk and a Drive' },
    redaction: { serves: `GET ${V}/redactions/{id}`, summary: 'One redaction (id)' },
    source: { serves: `GET ${V}/source`, summary: 'The connected bucket' },
    source_runs: { serves: `GET ${V}/source/runs`, summary: 'Its sync runs' },
    s3_config: { serves: `GET ${V}/s3-config`, summary: 'CORS, lifecycle and upload rules of the volume as an S3 bucket' },
    wait: { serves: `GET ${V}/wait`, summary: 'Wait until every mount shows a version (commit)' },
    wait_mount: { serves: `GET ${V}/mounts/{mount}/wait`, summary: 'Wait until one mount (mount) shows a version (commit)' },
  } },
  [`POST ${V}`]: { param: 'action', default: null, choices: {
    open: { serves: `PUT ${V}`, summary: 'Open the volume of this name, creating it when there is none' },
    commit: { serves: `POST ${V}/commit`, summary: 'Save a version now' },
    restore: { serves: `POST ${V}/restore`, summary: 'Go back to a saved version' },
    fork: { serves: `POST ${V}/fork`, summary: 'Make a new volume from this one or a version of it' },
    convert: { serves: `POST ${V}/convert`, summary: 'Convert between a Disk and a Drive' },
    tag: { serves: `PUT ${V}/tags/{tag}`, summary: 'Name a version (tag)' },
    untag: { serves: `DELETE ${V}/tags/{tag}`, summary: 'Remove a name (tag)' },
    redact: { serves: `POST ${V}/redactions`, summary: 'Remove versions\' content for good' },
    keep_alive: { serves: `POST ${V}/heartbeat`, summary: 'Keep a temporary volume' },
    s3_config: { serves: `PATCH ${V}/s3-config`, summary: 'Set CORS, lifecycle or upload rules (null removes one)' },
  } },
  [`GET ${V}/files`]: { param: 'view', default: 'list', choices: {
    list: { serves: `GET ${V}/files`, summary: 'List a folder' },
    stat: { serves: `GET ${V}/files/stat`, summary: 'One file or folder' },
    usage: { serves: `GET ${V}/files/usage`, summary: 'File count and bytes under a path' },
  } },
  [`POST ${V}/files`]: { param: 'action', default: null, choices: {
    copy: { serves: `POST ${V}/files/copy`, summary: 'Copy a file or folder (Disks)' },
    move: { serves: `POST ${V}/files/move`, summary: 'Move or rename a file or folder' },
    folder: { serves: `POST ${V}/files/folder`, summary: 'Create a folder' },
    symlink: { serves: `POST ${V}/files/symlink`, summary: 'Create a symbolic link (Drives)' },
    attributes: { serves: `PATCH ${V}/files`, summary: 'Set permissions or modification time (Drives)' },
  } },
  [`POST ${V}/source`]: { param: 'action', default: 'connect', choices: {
    connect: { serves: `POST ${V}/source`, summary: 'Connect a bucket' },
    test: { serves: `POST ${V}/source/test`, summary: 'Test the connected bucket' },
    sync: { serves: `POST ${V}/source/sync`, summary: 'Start an import, export or verify run' },
    cancel: { serves: `POST ${V}/source/cancel`, summary: 'Cancel the running sync' },
    disconnect: { serves: `DELETE ${V}/source`, summary: 'Disconnect the bucket' },
  } },
  [`POST ${MOUNT}`]: { param: 'action', default: 'attach', choices: {
    attach: { serves: `POST ${MOUNT}`, summary: 'Attach a volume to a running sandbox' },
    commit: { serves: `POST ${MOUNT}/commit`, summary: 'Save this mount\'s changes' },
    pull: { serves: `POST ${MOUNT}/pull`, summary: 'Bring the latest version into this mount' },
  } },
};

/** Earlier routes no view or action stands for, and why they are not in the public reference. */
export const INTERNAL_VOLUME_OPERATIONS: Record<string, string> = {
  [`POST ${V}/files/upload`]: 'chunked upload protocol: the SDKs, the CLI and the S3 API upload large files',
  [`GET ${V}/files/upload`]: 'chunked upload protocol',
  [`PUT ${V}/files/upload/{uploadId}/blocks/{sha}`]: 'chunked upload protocol',
  [`POST ${V}/files/upload/{uploadId}/commit`]: 'chunked upload protocol',
  [`DELETE ${V}/files/upload/{uploadId}`]: 'chunked upload protocol',
  [`PUT ${V}/s3-config`]: 'replaces every rule at once: the s3_config action sets each, and null removes one',
  [`GET ${MOUNT}`]: 'one entry of the sandbox\'s mount list (GET /v1/sandboxes/{id}/volumes)',
};

const PUBLIC = new Set<string>(PUBLIC_VOLUME_OPERATIONS);

/** Every earlier route that still answers but is not in the public reference. */
export const LEGACY_VOLUME_OPERATIONS: ReadonlySet<string> = new Set([
  ...Object.values(VOLUME_SELECTORS).flatMap((s) => Object.values(s.choices).map((c) => c.serves)).filter((op) => !PUBLIC.has(op)),
  ...Object.keys(INTERNAL_VOLUME_OPERATIONS),
]);

/** The names of a path template's parameters that the operation's own path does not have: they come from the query. */
export function queryPathParams(op: string, serves: string): string[] {
  const own = new Set([...op.matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
  return [...serves.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).filter((n) => !own.has(n));
}

type Rule = { op: string; re: RegExp; names: string[]; sel: Selector };
// A volume cannot be addressed by these names: they are routes of their own.
const RESERVED = '(?!(?:limits|s3-credentials|sources)(?:/|$))';
const RULES: Record<string, Rule[]> = {};
for (const [op, sel] of Object.entries(VOLUME_SELECTORS)) {
  const [method, path] = op.split(' ') as [string, string];
  const names: string[] = [];
  const src = path.replace(/\{(\w+)\}/g, (_, n) => { names.push(n); return `${n === 'v' ? RESERVED : ''}([^/]+)`; });
  (RULES[method] ??= []).push({ op, re: new RegExp(`^${src}$`), names, sel });
}

const DOTS = /^\.{1,2}$/;

/** The request a view or an action stands for, or null when the request is to be routed as it came. */
export function servedVolumeTarget(method: string, pathname: string, search: string): { method: string; pathname: string; search: string } | null {
  if (!search || !(pathname.startsWith('/v1/volumes') || pathname.startsWith('/v1/sandboxes/'))) return null;
  const read = method === 'HEAD' ? 'GET' : method;
  for (const { op, re, names, sel } of RULES[read] ?? []) {
    const m = re.exec(pathname);
    if (!m) continue;
    const q = new URLSearchParams(search);
    const asked = q.getAll(sel.param);
    const choice = asked.length === 1 && Object.hasOwn(sel.choices, asked[0]!) ? sel.choices[asked[0]!]! : null;
    // Nothing named, or a name this operation does not have: the route
    // refuses the latter itself (refuseUnknownSelector), after every gate.
    if (!choice) return null;
    q.delete(sel.param);
    const [to, template] = choice.serves.split(' ') as [string, string];
    const fromQuery = new Set(queryPathParams(op, choice.serves));
    let ok = true;
    const path = template.replace(/\{(\w+)\}/g, (_, n: string) => {
      if (!fromQuery.has(n)) return m[names.indexOf(n) + 1]!;
      const all = q.getAll(n);
      // "." and ".." would climb out of the path they are put in.
      if (all.length !== 1 || !all[0] || DOTS.test(all[0])) { ok = false; return ''; }
      q.delete(n);
      return encodeURIComponent(all[0]);
    });
    if (!ok) return null;
    const rest = q.toString();
    return { method: method === 'HEAD' ? 'HEAD' : to, pathname: path, search: rest ? `?${rest}` : '' };
  }
  return null;
}

/**
 * The request for the route a volume request's view or action stands for, or
 * the request itself. For ingress, after the peer address is stamped and
 * before any middleware: everything downstream sees only the route served.
 */
export function volumeOperationRequest(req: Request): Request {
  const url = new URL(req.url);
  const to = servedVolumeTarget(req.method, url.pathname, url.search);
  if (!to) return req;
  const headers = new Headers(req.headers);
  // A DELETE served here takes no body; the POST that named it may carry one.
  const body = to.method === 'GET' || to.method === 'HEAD' || to.method === 'DELETE' ? null : req.body;
  if (!body) { headers.delete('content-length'); headers.delete('content-type'); headers.delete('transfer-encoding'); }
  return new Request(`${url.origin}${to.pathname}${to.search}`,
    { method: to.method, headers, body, signal: req.signal, ...(body ? { duplex: 'half' } : {}) } as RequestInit);
}

/**
 * Why a request that reached its route still names a view or an action: the
 * name is not one of the operation's, or a value it needs is missing. null:
 * nothing to refuse.
 */
export function selectorProblem(method: string, pathname: string, search: string): string | null {
  const read = method === 'HEAD' ? 'GET' : method;
  for (const { op, re, sel } of RULES[read] ?? []) {
    if (!re.test(pathname)) continue;
    const asked = new URLSearchParams(search).getAll(sel.param);
    if (!asked.length) return sel.default === null ? `${sel.param} is required: ${Object.keys(sel.choices).join(', ')}` : null;
    const choice = asked.length === 1 && Object.hasOwn(sel.choices, asked[0]!) ? sel.choices[asked[0]!]! : null;
    if (!choice) return `${sel.param} must be one of ${Object.keys(sel.choices).join(', ')}`;
    const need = queryPathParams(op, choice.serves);
    return need.length ? `${sel.param}=${asked[0]} needs ${need.join(' and ')} in the query` : null;
  }
  return null;
}
