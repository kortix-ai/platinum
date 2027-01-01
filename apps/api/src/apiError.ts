// Central error contract for the API.
//
// Every error response is the envelope `{ error: <human message>, code:
// <stable machine code>, ...extra }`. Clients branch on `code` (stable), never
// on `error` (free to be reworded). Two layers guarantee this:
//
//  1. err()/ErrorCodes — call sites SHOULD use these for a SEMANTIC code
//     (sandbox_not_running, template_in_use, …) where the distinction matters.
//  2. ensureErrorCode middleware — a single response choke point that injects a
//     STATUS-derived code into ANY 4xx/5xx JSON `{error}` body that escaped
//     without one. This is the structural guarantee: the contract can't drift
//     no matter who writes the next handler, which is exactly what was missing
//     before (242 hand-written `c.json({error})` sites, code on only ~15).
//
// The status→code map is intentionally MESSAGE-INDEPENDENT: a code that changed
// when someone reworded a message would defeat the entire point of having codes.

import { noteReqErr } from './reqErrLog';

// Stable HTTP-status → machine code. Matches the codes app.onError already
// emits (bad_request/unauthorized/internal) so the whole surface is uniform.
const STATUS_CODE: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  402: 'payment_required',
  403: 'forbidden',
  404: 'not_found',
  405: 'method_not_allowed',
  408: 'request_timeout',
  409: 'conflict',
  410: 'gone',
  413: 'payload_too_large',
  415: 'unsupported_media_type',
  422: 'unprocessable_entity',
  429: 'rate_limited',
  500: 'internal',
  501: 'not_implemented',
  502: 'upstream_error',
  503: 'unavailable',
  504: 'upstream_timeout',
};

export function deriveErrorCode(status: number): string {
  const c = STATUS_CODE[status];
  if (c) return c;
  if (status >= 500) return 'internal';
  if (status >= 400) return 'request_failed';
  return 'error';
}

// Well-known SEMANTIC codes. Use these at call sites (via err()) where the
// status-derived code would be too coarse for a client to act on. Add freely —
// snake_case, grouped by domain. This is documentation + a single source of
// truth, not a closed enum (deriveErrorCode covers anything not listed).
export const ErrorCodes = {
  // generic
  NOT_FOUND: 'not_found',
  FORBIDDEN: 'forbidden',
  UNAUTHORIZED: 'unauthorized',
  CONFLICT: 'conflict',
  BAD_REQUEST: 'bad_request',
  RATE_LIMITED: 'rate_limited',
  UNAVAILABLE: 'unavailable',
  NOT_IMPLEMENTED: 'not_implemented',
  // sandboxes
  SANDBOX_NOT_FOUND: 'sandbox_not_found',
  PATH_NOT_FOUND: 'path_not_found',
  SANDBOX_NOT_RUNNING: 'sandbox_not_running',
  OPERATION_IN_PROGRESS: 'operation_in_progress',
  CAPACITY_EXHAUSTED: 'capacity_exhausted',
  CREATION_DISABLED: 'creation_disabled',
  INSUFFICIENT_CREDITS: 'insufficient_credits',
  RUNTIME_NOT_IMPLEMENTED: 'runtime_not_implemented',
  GPU_NOT_ENABLED: 'gpu_not_enabled',
  GPU_UNSUPPORTED: 'gpu_unsupported',
  GPU_TYPE_UNAVAILABLE: 'gpu_type_unavailable',
  GPU_TEMPLATE_UNAVAILABLE: 'gpu_template_unavailable',
  // templates
  TEMPLATE_NOT_FOUND: 'template_not_found',
  TEMPLATE_IN_USE: 'template_in_use',
  ORG_TEMPLATE_QUOTA_EXCEEDED: 'org_template_quota_exceeded',
  TEMPLATE_SIZE_CAP_EXCEEDED: 'template_size_cap_exceeded',
  FLOATING_TAG_REJECTED: 'floating_tag_rejected',
  // volumes
  VOLUME_NOT_FOUND: 'volume_not_found',
  VOLUME_EXISTS: 'volume_exists',
  VOLUME_BUSY: 'volume_busy',
  PATH_EXISTS: 'path_exists',
  NOT_A_DIRECTORY: 'not_a_directory',
  NOT_A_FILE: 'not_a_file',
  DISK_FULL: 'disk_full',
  DIRECTORY_NOT_EMPTY: 'directory_not_empty',
  QUOTA_EXCEEDED: 'quota_exceeded',
  READ_ONLY_MOUNT: 'read_only_mount',
  SUB_PATH_TOO_LARGE: 'sub_path_too_large',
  COMMIT_FAILED: 'commit_failed',
  TEMPLATE_LACKS_VOLUME_SUPPORT: 'template_lacks_volume_support',
  // auth
  SCOPE_FORBIDDEN: 'scope_forbidden',
  INVALID_API_KEY: 'invalid_api_key',
} as const;

type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes] | string;

// err(c, status, code, message, extra?) — the explicit-code helper. Returns the
// canonical envelope. Prefer this at call sites over a bare c.json({error}).
export function err(c: any, status: number, code: ErrorCode, message: string, extra?: Record<string, unknown>) {
  return c.json({ error: message, code, ...(extra ?? {}) }, status as any);
}

// ensureErrorCode — register EARLY (app.use('*', ...)). After the handler runs,
// if the response is a 4xx/5xx JSON `{error}` object with no `code`, inject the
// status-derived one. Explicit codes (from err() or inline) pass through
// untouched. Never throws — a safety net must not become a failure mode.
export async function ensureErrorCode(c: any, next: any) {
  await next();
  try {
    const status: number = c.res?.status ?? 200;
    if (status < 400) return;
    const ct = c.res.headers.get('content-type') ?? '';
    if (!ct.includes('application/json')) return;
    const body = await c.res.clone().json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return;
    if (body.code != null) { noteReqErr(c, body); return; }   // explicit code wins
    if (typeof body.error !== 'string') { noteReqErr(c, body); return; }   // only our {error} envelope
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');               // body grows; let it recompute
    const coded = { ...body, code: deriveErrorCode(status) };
    noteReqErr(c, coded);                           // the access log's [req-err] line (reqErrLog.ts)
    c.res = new Response(JSON.stringify(coded), { status, headers });
  } catch {
    /* never let the safety net break a response */
  }
}
