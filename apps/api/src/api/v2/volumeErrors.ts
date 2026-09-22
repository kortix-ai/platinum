// The /v2 volumes API answers every failure with one of ten codes.
//
// Each code has exactly one HTTP status, so a client can branch on either.
// Everything the host file gateway, the durable lifecycle operations or the
// admission checks can say collapses into these in ONE place (this file):
// no route invents a code, and no host or recovery vocabulary reaches a
// caller. An `unavailable` answer always carries Retry-After.
//
// Body: { error: <human message>, code: <one of the ten>, ...details }.

import { ZodError } from 'zod';
import { JuicefsVolumeLimitError } from '../../juicefsVolumeQuota';
import { JuicefsFilesystemRecoveryFenceError } from '../../juicefsVolumeOperations';
import { SharedVolumePathError } from '../../sharedVolumeStorage';

export const V2_ERROR_STATUS = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  invalid_argument: 400,
  already_exists: 409,
  in_use: 409,
  busy: 409,
  quota_exceeded: 413,
  unavailable: 503,
  internal: 500,
} as const;

export type V2ErrorCode = keyof typeof V2_ERROR_STATUS;

export const V2_RETRY_AFTER_SECONDS = 30;

export class V2Error extends Error {
  constructor(readonly code: V2ErrorCode, message: string, readonly details: Record<string, unknown> = {}, readonly httpStatus?: number) {
    super(message);
    this.name = 'V2Error';
  }
  get status(): number { return this.httpStatus ?? V2_ERROR_STATUS[this.code]; }
}

export const v2 = {
  notFound: (what = 'volume') => new V2Error('not_found', `${what} not found`),
  invalid: (message: string, details?: Record<string, unknown>) => new V2Error('invalid_argument', message, details),
  busy: (message: string, details?: Record<string, unknown>) => new V2Error('busy', message, details),
  inUse: (message: string, details?: Record<string, unknown>) => new V2Error('in_use', message, details),
  exists: (message: string, details?: Record<string, unknown>) => new V2Error('already_exists', message, details),
  quota: (message: string, limit: number, requested: number) => new V2Error('quota_exceeded', message, { limit, requested }),
  unavailable: (message = 'volume storage is temporarily unavailable; retry shortly') => new V2Error('unavailable', message),
  internal: (message = 'volume operation failed') => new V2Error('internal', message),
};

export function v2ErrorResponse(c: any, error: V2Error): Response {
  c.set('v2_answered', true);
  if (error.code === 'unavailable') c.header('Retry-After', String(V2_RETRY_AFTER_SECONDS));
  return c.json({ error: error.message, code: error.code, ...error.details }, error.status as any);
}

/**
 * Host file gateway codes (juicefs_file_gateway*.go) to the public set. The
 * host's own message is never forwarded; each entry carries ours.
 */
const HOST_CODES: Record<string, [V2ErrorCode, string]> = {
  not_found: ['not_found', 'path not found'],
  volume_not_found: ['not_found', 'volume not found'],
  path_unsafe: ['invalid_argument', 'path resolves through a symbolic link or leaves the volume'],
  path_invalid: ['invalid_argument', 'path must be a normalized, NFC, relative path'],
  path_reserved: ['invalid_argument', 'path uses a reserved name'],
  root_refused: ['invalid_argument', 'the volume root cannot be removed'],
  invalid_move: ['invalid_argument', 'destination is the source or inside it'],
  is_directory: ['invalid_argument', 'path is a directory'],
  not_a_directory: ['invalid_argument', 'a path component is not a directory'],
  exists_not_directory: ['invalid_argument', 'a path component exists and is not a directory'],
  not_regular_file: ['invalid_argument', 'path is not a regular file'],
  not_empty: ['in_use', 'directory is not empty; remove it recursively'],
  not_permitted: ['forbidden', 'path cannot be modified'],
  source_changed: ['busy', 'source changed while it was copied; retry'],
  quota_exceeded: ['quota_exceeded', "the volume's byte or inode quota is exhausted"],
  payload_mismatch: ['invalid_argument', 'request body length did not match its declared length'],
  length_required: ['invalid_argument', 'a valid Content-Length is required'],
  length_invalid: ['invalid_argument', 'a valid Content-Length is required'],
  bad_request: ['invalid_argument', 'invalid request'],
  bad_identity: ['invalid_argument', 'invalid request identity'],
  archive_invalid: ['invalid_argument', 'request body is not a valid tar archive'],
  archive_entry_invalid: ['invalid_argument', 'archive entry has an empty name'],
  archive_entry_unsafe: ['invalid_argument', 'archive entry name is not a normalized relative path'],
  archive_entry_unsupported: ['invalid_argument', 'archive entries must be regular files or directories'],
  archive_entry_too_large: ['invalid_argument', 'archive entries are limited to 64 MiB; send larger files as parts'],
  archive_too_large: ['invalid_argument', 'directory has more entries than one listing may carry; list a subdirectory'],
  already_exists: ['already_exists', 'path already exists; set force to overwrite'],
  part_checksum_mismatch: ['invalid_argument', 'part checksum does not match the bytes received'],
  part_out_of_range: ['invalid_argument', 'part extends past the declared file size'],
  upload_checksum_mismatch: ['invalid_argument', 'assembled file checksum does not match'],
  upload_size_mismatch: ['invalid_argument', 'staged data does not have the declared size'],
  upload_staging_missing: ['not_found', "the file's staged parts are gone; send its parts again"],
  upload_staging_invalid: ['not_found', "the file's staged parts are gone; send its parts again"],
  range_not_satisfiable: ['invalid_argument', 'requested range is not satisfiable'],
  precondition_failed: ['busy', 'the file changed since its ETag was read'],
  volume_exists: ['already_exists', 'volume storage already exists with different limits'],
  volume_busy: ['in_use', 'volume is attached on the host'],
  lifecycle_uncertain: ['unavailable', 'volume storage did not confirm the change; it will be retried'],
  host_unavailable: ['unavailable', 'volume storage is temporarily unavailable; retry shortly'],
  gateway_busy: ['unavailable', 'volume storage is at capacity; retry shortly'],
  gateway_disabled: ['unavailable', 'volume storage is temporarily unavailable; retry shortly'],
};

/** Host codes a DIFFERENT host might still serve. */
export const HOST_RETRYABLE_CODES = new Set(['host_unavailable', 'gateway_busy', 'gateway_disabled']);

export function v2ErrorFromHost(code: string | undefined, httpStatus?: number): V2Error {
  const mapped = code ? HOST_CODES[code] : undefined;
  if (!mapped) return v2.internal();
  // 412/416 keep their HTTP meaning on the content route; the code is still one of the ten.
  const keepStatus = code === 'precondition_failed' ? 412 : code === 'range_not_satisfiable' ? 416 : undefined;
  return new V2Error(mapped[0], mapped[1], {}, keepStatus ?? (httpStatus === 412 || httpStatus === 416 ? httpStatus : undefined));
}

/** Admission refusals raised by the shared JuiceFS modules. */
const LIMIT_CODES: Record<string, V2ErrorCode> = {
  volume_not_found: 'not_found',
  juicefs_volume_not_found: 'not_found',
  juicefs_snapshot_not_ready: 'busy',
  juicefs_emergency_write_lock: 'unavailable',
  juicefs_rw_mount_disabled: 'unavailable',
  juicefs_snapshots_disabled: 'unavailable',
  juicefs_volume_creation_disabled: 'unavailable',
  juicefs_mount_path_collision: 'in_use',
  juicefs_concurrent_writers_unsupported: 'quota_exceeded',
  juicefs_rw_attachment_limit: 'quota_exceeded',
  juicefs_mounted_limit: 'quota_exceeded',
  juicefs_snapshot_count: 'quota_exceeded',
  juicefs_snapshot_aggregate_capacity: 'quota_exceeded',
  juicefs_snapshot_aggregate_inodes: 'quota_exceeded',
  juicefs_volume_max_count: 'quota_exceeded',
  juicefs_volume_max_count_manual_recovery: 'quota_exceeded',
  juicefs_volume_max_size: 'quota_exceeded',
  juicefs_volume_max_inodes: 'quota_exceeded',
  juicefs_volume_aggregate_capacity: 'quota_exceeded',
  juicefs_volume_invalid_quota: 'invalid_argument',
  juicefs_snapshot_invalid_reservation: 'invalid_argument',
};

export function v2ErrorFromLimit(error: JuicefsVolumeLimitError): V2Error {
  const code = LIMIT_CODES[error.code]
    ?? (error.status === 503 ? 'unavailable' : error.status === 429 ? 'quota_exceeded' : error.status === 413 ? 'quota_exceeded' : 'busy');
  return new V2Error(code, error.message);
}

/** Anything a v2 handler throws, as a V2Error. Unknown errors are logged, never echoed. */
export function toV2Error(error: unknown): V2Error {
  if (error instanceof V2Error) return error;
  if (error instanceof JuicefsVolumeLimitError) return v2ErrorFromLimit(error);
  // Every recovery fence reads the same to a caller: not now, try again.
  if (error instanceof JuicefsFilesystemRecoveryFenceError) return v2.unavailable();
  if (error instanceof SharedVolumePathError) return v2.invalid(error.message);
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return v2.invalid(issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid request body');
  }
  if (error instanceof SyntaxError) return v2.invalid('request body is not valid JSON');
  if ((error as any)?.code === '23505') return v2.exists('a resource with this identity already exists');
  console.error(`[volumes-v2] unexpected error: ${String((error as Error)?.stack ?? error).slice(0, 2000)}`);
  return v2.internal();
}

const AUTH_CODES: Record<number, V2ErrorCode> = { 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 429: 'unavailable', 402: 'forbidden', 410: 'forbidden' };

/**
 * Outer middleware for /v2: answers produced BEFORE a v2 handler runs (auth,
 * scope, spend and suspension gates, route misses) speak the same ten codes.
 * A v2 handler's own answer already does and passes through untouched.
 */
export async function v2ErrorEnvelope(c: any, next: any): Promise<void> {
  await next();
  try {
    const status: number = c.res?.status ?? 200;
    if (status < 400 || c.get('v2_answered')) return;
    const ct = c.res.headers.get('content-type') ?? '';
    const body = ct.includes('application/json') ? await c.res.clone().json().catch(() => null) : null;
    const code = AUTH_CODES[status] ?? (status >= 500 ? 'internal' : 'invalid_argument');
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    if (code === 'unavailable') headers.set('Retry-After', headers.get('Retry-After') ?? String(V2_RETRY_AFTER_SECONDS));
    const message = typeof body?.error === 'string' ? body.error : 'request failed';
    c.res = new Response(JSON.stringify({ error: message, code }), { status: V2_ERROR_STATUS[code], headers });
  } catch { /* never let the envelope break a response */ }
}
