// The volumes API answers every failure with one of ten codes.
//
// Each code has exactly one HTTP status, so a client can branch on either.
// Everything the host file gateway, the durable lifecycle operations or the
// admission checks can say collapses into these in ONE place (this file):
// no route invents a code, and no host or recovery vocabulary reaches a
// caller. An `unavailable` answer carries Retry-After, except one that no
// retry can fix (a feature this deployment or organization does not have),
// which says `retryable: false` instead.
//
// Body: { error: <human message>, code: <one of the ten>, ...details }.

import { ZodError } from 'zod';
import type { volumes } from '../../db/schema';
import { JuicefsVolumeLimitError } from '../../juicefsVolumeQuota';
import { JuicefsFilesystemRecoveryFenceError } from '../../juicefsVolumeOperations';

export const VOLUME_ERROR_STATUS = {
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

export type VolumeErrorCode = keyof typeof VOLUME_ERROR_STATUS;

export const VOLUME_RETRY_AFTER_SECONDS = 30;

export class VolumeError extends Error {
  constructor(readonly code: VolumeErrorCode, message: string, readonly details: Record<string, unknown> = {}, readonly httpStatus?: number) {
    super(message);
    this.name = 'VolumeError';
  }
  get status(): number { return this.httpStatus ?? VOLUME_ERROR_STATUS[this.code]; }
}

/** A route's ref names one of the caller's older Local or object-storage
 *  volumes, which the older /v1/volumes routes still serve (delete above
 *  all). A route that has no older twin answers it as not found. */
export class LegacyVolumeRef extends Error {
  constructor(readonly volume: typeof volumes.$inferSelect) { super('legacy volume'); }
}

export const volErr = {
  notFound: (what = 'volume') => new VolumeError('not_found', `${what} not found`),
  invalid: (message: string, details?: Record<string, unknown>) => new VolumeError('invalid_argument', message, details),
  busy: (message: string, details?: Record<string, unknown>) => new VolumeError('busy', message, details),
  inUse: (message: string, details?: Record<string, unknown>) => new VolumeError('in_use', message, details),
  exists: (message: string, details?: Record<string, unknown>) => new VolumeError('already_exists', message, details),
  quota: (message: string, limit: number, requested: number) => new VolumeError('quota_exceeded', message, { limit, requested }),
  unavailable: (message = 'volume storage is temporarily unavailable; retry shortly') => new VolumeError('unavailable', message),
  /** Unavailable until an operator changes something: no Retry-After. */
  notEnabled: (message: string) => new VolumeError('unavailable', message, { retryable: false }),
  internal: (message = 'volume operation failed') => new VolumeError('internal', message),
};

export function volumeErrorResponse(c: any, error: VolumeError): Response {
  c.set('volume_answered', true);
  if (error.code === 'unavailable' && error.details.retryable !== false) c.header('Retry-After', String(VOLUME_RETRY_AFTER_SECONDS));
  return c.json({ error: error.message, code: error.code, ...error.details }, error.status as any);
}

/**
 * Host file gateway codes (juicefs_file_gateway*.go) to the public set. The
 * host's own message is never forwarded; each entry carries ours.
 */
const HOST_CODES: Record<string, [VolumeErrorCode, string]> = {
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

export function volumeErrorFromHost(code: string | undefined, httpStatus?: number): VolumeError {
  const mapped = code ? HOST_CODES[code] : undefined;
  if (!mapped) return volErr.internal();
  // 412/416 keep their HTTP meaning on the content route; the code is still one of the ten.
  const keepStatus = code === 'precondition_failed' ? 412 : code === 'range_not_satisfiable' ? 416 : undefined;
  return new VolumeError(mapped[0], mapped[1], {}, keepStatus ?? (httpStatus === 412 || httpStatus === 416 ? httpStatus : undefined));
}

/** Admission refusals raised by the shared JuiceFS modules. */
const LIMIT_CODES: Record<string, VolumeErrorCode> = {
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

/** Limit refusals that are organization configuration, not a passing condition. */
const NOT_ENABLED_LIMITS = new Set(['juicefs_snapshots_disabled', 'juicefs_volume_creation_disabled']);

export function volumeErrorFromLimit(error: JuicefsVolumeLimitError): VolumeError {
  if (NOT_ENABLED_LIMITS.has(error.code)) return volErr.notEnabled(error.message);
  const code = LIMIT_CODES[error.code]
    ?? (error.status === 503 ? 'unavailable' : error.status === 429 ? 'quota_exceeded' : error.status === 413 ? 'quota_exceeded' : 'busy');
  return new VolumeError(code, error.message);
}

/** Anything a volumes handler throws, as a VolumeError. Unknown errors are logged, never echoed. */
export function toVolumeError(error: unknown): VolumeError {
  if (error instanceof VolumeError) return error;
  if (error instanceof LegacyVolumeRef) return volErr.notFound();
  if (error instanceof JuicefsVolumeLimitError) return volumeErrorFromLimit(error);
  // Every recovery fence reads the same to a caller: not now, try again.
  if (error instanceof JuicefsFilesystemRecoveryFenceError) return volErr.unavailable();
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    return volErr.invalid(issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'invalid request body');
  }
  if (error instanceof SyntaxError) return volErr.invalid('request body is not valid JSON');
  if ((error as any)?.code === '23505') return volErr.exists('a resource with this identity already exists');
  console.error(`[volumes] unexpected error: ${String((error as Error)?.stack ?? error).slice(0, 2000)}`);
  return volErr.internal();
}

const AUTH_CODES: Record<number, VolumeErrorCode> = { 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 429: 'unavailable', 402: 'forbidden', 410: 'forbidden' };

/**
 * Outer middleware for the volumes API: answers produced BEFORE a volumes handler runs (auth,
 * scope, spend and suspension gates, route misses) speak the same ten codes.
 * A volumes handler's own answer already does and passes through untouched.
 */
export async function volumeErrorEnvelope(c: any, next: any): Promise<void> {
  await next();
  try {
    const status: number = c.res?.status ?? 200;
    // An older volume handed on to its older route keeps that route's answer.
    if (status < 400 || c.get('volume_answered') || c.get('volume_legacy')) return;
    const ct = c.res.headers.get('content-type') ?? '';
    const body = ct.includes('application/json') ? await c.res.clone().json().catch(() => null) : null;
    const code = AUTH_CODES[status] ?? (status >= 500 ? 'internal' : 'invalid_argument');
    const headers = new Headers(c.res.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json');
    if (code === 'unavailable') headers.set('Retry-After', headers.get('Retry-After') ?? String(VOLUME_RETRY_AFTER_SECONDS));
    const message = typeof body?.error === 'string' ? body.error : 'request failed';
    c.res = new Response(JSON.stringify({ error: message, code }), { status: VOLUME_ERROR_STATUS[code], headers });
  } catch { /* never let the envelope break a response */ }
}
