// Optional mounts, the decision half: what a failure to prepare or attach a
// mount the caller marked `required: false` means for that mount. No I/O, no
// imports from mounts.ts, so every layer (prepare, the create route, the host
// reports, the retry loop) can call it.
//
// A required mount fails its request as it always did. An optional one never
// does: it is HELD by the control plane (volume_mounts.retry_at set, no host
// has a device for it) in one of two states.
//
//   pending  the cause can clear on its own: a sub_path image still being
//            derived, a derivation that failed, the gateway down, another
//            writer still saving, the volume busy, a host that refused the
//            device. Retried with exponential backoff, 2 s doubling to 5 min.
//   failed   the cause is in the data or the request: the folder is too large
//            for a sub_path image, the folder or ref does not exist, the path
//            is a file. Retried when what decided it changes: the volume's
//            head (a commit can add or shrink the folder) or the size cap.
//
// Prod 2026-11-01: one drive folder's derivation ran over the gateway's
// scratch budget, and every create that mounted the folder answered 503
// (108 sandboxes in one project). Marked optional, those creates answer 201
// with the mount pending and the box running.

/** The decision for one failed optional mount. */
export type HoldDecision = {
  state: 'pending' | 'failed';
  /** Machine code, stable for clients (the error table in docs/volumes.md). */
  code: string;
  /** Human sentence. */
  error: string;
  /** Extra fields the caller sees: bytes and max_bytes for sub_path_too_large. */
  detail: Record<string, unknown>;
};

/** A failure whose code does not say it on its own (a 503 'unavailable'), named at the throw. */
const HOLD_CODE = Symbol('holdCode');

/**
 * Tag an error with the hold code an optional mount gets for it. The tag is a
 * symbol property: a required mount's error response (err(): code, message,
 * extra) never shows it.
 */
export function withHoldCode<E extends Error>(e: E, code: string): E {
  Object.defineProperty(e, HOLD_CODE, { value: code, enumerable: false });
  return e;
}

/** Codes whose cause is in the data or the request: no retry clears them while nothing changes. */
const DETERMINISTIC = new Set([
  'sub_path_too_large', 'sub_path_not_found', 'not_a_directory', 'volume_not_found', 'volume_in_other_region',
  'ref_not_found', 'ref_expired', 'conflict', 'template_lacks_volume_support', 'volume_store_mismatch',
  'bad_request', 'insufficient_scope', 'read_only_mount', 'path_exists', 'mount_path_invalid',
]);

/** Codes a mount is held pending for, beside every code not listed (an unknown failure is retried). */
export const RETRYABLE_EXAMPLES = [
  'sub_path_deriving', 'sub_path_derive_failed', 'volume_head_missing', 'gateway_unavailable', 'volume_flushing',
  'volume_busy', 'volume_in_use', 'root_volume_in_use', 'quota_exceeded', 'host_cannot_mount', 'attach_failed', 'unavailable',
] as const;

/**
 * What a failure means for an optional mount. Anything the classifier does
 * not know (a database error, a bug) is held pending, never thrown: an
 * optional mount must not fail its request for any reason.
 */
export function classifyMountFailure(e: unknown): HoldDecision {
  const any = e as { status?: number; code?: unknown; message?: unknown; extra?: Record<string, unknown>; name?: string; [HOLD_CODE]?: string } | null;
  const tagged = any?.[HOLD_CODE];
  const raw = typeof any?.code === 'string' ? any.code : '';
  const gateway = any?.name === 'GatewayError';
  const code = tagged ?? (gateway ? 'gateway_unavailable' : raw || 'unavailable');
  const error = String(any?.message ?? e ?? 'the mount could not be prepared').slice(0, 1000);
  const extra = any?.extra ?? {};
  const detail: Record<string, unknown> = {};
  if (code === 'sub_path_too_large') {
    if (extra.bytes !== undefined) detail.bytes = Number(extra.bytes);
    if (extra.max_bytes !== undefined) detail.max_bytes = Number(extra.max_bytes);
  }
  if (typeof extra.retry_after === 'number') detail.retry_after = extra.retry_after;
  return { state: DETERMINISTIC.has(code) ? 'failed' : 'pending', code, error, detail };
}

/** The first retry of a pending mount, and the cap its doubling stops at. */
export const HOLD_BACKOFF_MIN_MS = 2_000;
export const HOLD_BACKOFF_MAX_MS = 5 * 60_000;

/**
 * When a pending mount that has been retried `attempts` times is tried next:
 * 2 s, 4 s, 8 s ... 5 min, then every 5 min for as long as its sandbox runs.
 * A retry costs a few database reads and at most one derivation per folder
 * per DERIVE_RETRY_S, however many mounts wait on it.
 */
export function holdBackoffMs(attempts: number): number {
  const n = Math.max(0, Math.min(30, Math.floor(attempts)));
  return Math.min(HOLD_BACKOFF_MAX_MS, HOLD_BACKOFF_MIN_MS * 2 ** n);
}

/**
 * How long a failed derivation of one (commit, folder) answers every mount
 * that asks for it with its failure instead of starting another: the
 * retries of many held mounts of one folder share one derivation a minute.
 */
export const DERIVE_RETRY_S = 60;
