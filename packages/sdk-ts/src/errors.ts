// Typed error hierarchy. `PlatinumError` stays the base class every SDK call
// can throw — existing `catch (e instanceof PlatinumError)` code keeps working —
// while subclasses let callers branch on the failure kind without parsing
// status codes:
//
//   try { await sbx.exec(['...']) }
//   catch (e) {
//     if (e instanceof NotFoundError)  ...   // sandbox gone
//     if (e instanceof RateLimitError) ...   // still limited after the client's retries
//     if (e instanceof ConflictError)  ...   // e.g. sandbox_not_running
//   }
//
// The API guarantees a machine-readable `code` field on every error body
// (ensureErrorCode in the control plane); it is surfaced as `.code` and folded
// into the message so `String(err)` alone is actionable.

export class PlatinumError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message: string,
    /** Machine-readable error code from the API body (e.g. `sandbox_not_running`). */
    public readonly code?: string,
  ) {
    super(message);
    this.name = 'PlatinumError';
  }

  /** The Idempotency-Key the failed request carried, when it sent one. When
   *  the outcome is unknown (a lost response, timeout or 5xx), resend the call
   *  with the same key to recover the same operation. */
  idempotencyKey?: string;
}

/** 400 / 422 — the request body or params failed validation. `body` carries
 *  the API's structured detail (zod issues) — print it when debugging. */
export class ValidationError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'ValidationError';
  }
}

/** 401 — missing/invalid/revoked API key. */
export class AuthenticationError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'AuthenticationError';
  }
}

/** 403 — authenticated but not allowed (scope or role). */
export class ForbiddenError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'ForbiddenError';
  }
}

/** 404 — sandbox/template/resource does not exist (or was deleted). */
export class NotFoundError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'NotFoundError';
  }
}

/** 409 — valid request, wrong state (e.g. `sandbox_not_running`, name taken,
 *  operation already in progress). Inspect `.code` to branch. */
export class ConflictError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'ConflictError';
  }
}

/** 429 — rate limited, still, after the client's retries (`retries`, default 3);
 *  back off using `retryAfterSeconds` when the server provided it. */
export class RateLimitError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string,
              public readonly retryAfterSeconds?: number) {
    super(status, body, message, code);
    this.name = 'RateLimitError';
  }
}

/** 5xx — the API or data plane failed; the request may or may not have taken effect. */
export class ServerError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'ServerError';
  }
}

/** Client-side timeout — the HTTP request was aborted by the SDK's own timer,
 *  or a wait helper (waitRunning/waitState/Template.build) hit its deadline.
 *  status is always 0. */
export class PlatinumTimeoutError extends PlatinumError {
  constructor(body: unknown, message: string, code = 'client_timeout') {
    super(0, body, message, code);
    this.name = 'PlatinumTimeoutError';
  }
}

/** The CONTROL PLANE cannot do an atomic replace: it has no
 *  `PUT /v1/sandboxes/{id}/files/atomic` route, so it answered the route itself
 *  with a 404.
 *
 *  This is deliberately NOT a silent downgrade. An atomic replace asked for as
 *  a query flag on the ordinary write would have been IGNORED by an older
 *  control plane, which would then have performed the in-place write the caller
 *  was trying to avoid and returned 200 — and by the time the caller could
 *  check anything, the unsafe write had already happened. A separate route
 *  cannot be misread that way: it is either there or it is a 404.
 *
 *  Distinct from a 409 `atomic_write_unsupported` (a ConflictError), which
 *  means the control plane DOES support it but this sandbox's in-VM agent
 *  predates the guest verb — rebuild the template for that one. Here the fix is
 *  to upgrade the control plane, or to call `files.write()` and accept a
 *  non-atomic in-place write. */
export class AtomicReplaceUnsupportedError extends PlatinumError {
  constructor(status: number, body: unknown, message: string) {
    super(status, body, message, 'atomic_replace_unsupported');
    this.name = 'AtomicReplaceUnsupportedError';
  }
}

/** Transport failure — DNS, refused connection, TLS, socket reset. status is
 *  always 0; `.cause` carries the underlying runtime error. */
export class PlatinumConnectionError extends PlatinumError {
  constructor(body: unknown, message: string, cause?: unknown) {
    super(0, body, message, 'connection_error');
    this.name = 'PlatinumConnectionError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

// ── Volumes: the closed error set, keyed on `code` ──
//
// Each one extends the status class it arrives as, so existing
// `instanceof ConflictError` / `NotFoundError` checks keep matching.

/** One process pinning a volume mount: an open fd, cwd, root, mmap or exe. */
export interface VolumeHolder { pid: number; comm: string; kind: 'fd' | 'cwd' | 'root' | 'mmap' | 'exe' | string; path: string; }

function bodyField<T>(body: unknown, key: string): T | undefined {
  return body && typeof body === 'object' ? (body as Record<string, unknown>)[key] as T | undefined : undefined;
}

/** 404 `volume_not_found`. */
export class VolumeNotFoundError extends NotFoundError {
  constructor(status: number, body: unknown, message: string, code = 'volume_not_found') {
    super(status, body, message, code);
    this.name = 'VolumeNotFoundError';
  }
}

/** 409 `volume_exists` — the name is taken (names are unique per org, case-insensitively). */
export class VolumeExistsError extends ConflictError {
  readonly volumeName?: string;
  constructor(status: number, body: unknown, message: string, code = 'volume_exists') {
    super(status, body, message, code);
    this.name = 'VolumeExistsError';
    this.volumeName = bodyField<string>(body, 'name');
  }
}

/** 409 `volume_busy`. A pull or detach found processes holding the mount
 *  (`holders`), or a volume delete found live mounts (`mounts`). */
export class VolumeBusyError extends ConflictError {
  readonly holders: VolumeHolder[];
  readonly mounts: unknown[];
  constructor(status: number, body: unknown, message: string, code = 'volume_busy') {
    super(status, body, message, code);
    this.name = 'VolumeBusyError';
    this.holders = bodyField<VolumeHolder[]>(body, 'holders') ?? [];
    this.mounts = bodyField<unknown[]>(body, 'mounts') ?? [];
  }
}

/** 403 `quota_exceeded`. `limit` says which one: `volumes`, `bytes`, `stored_bytes` (history, tags and pending uploads), `tags` or `mounts`. */
export class QuotaExceededError extends ForbiddenError {
  readonly limit?: string;
  readonly max?: number;
  /** On a `stored_bytes` refusal of a `never_expire` volume whose `retention.max_stored_bytes` holds its budget down,
   *  when the budget without that value takes the refused write: that budget (the body's `max_without_max_stored_bytes`).
   *  A `PATCH` that removes `max_stored_bytes` gives it. Undefined when no such `PATCH` lets the write pass. */
  readonly maxWithoutMaxStoredBytes?: number;
  constructor(status: number, body: unknown, message: string, code = 'quota_exceeded') {
    super(status, body, message, code);
    this.name = 'QuotaExceededError';
    this.limit = bodyField<string>(body, 'limit');
    this.max = bodyField<number>(body, 'max');
    this.maxWithoutMaxStoredBytes = bodyField<number>(body, 'max_without_max_stored_bytes');
  }
}

/** 409 `read_only_mount` — commit on a mount attached read-only. */
export class ReadOnlyMountError extends ConflictError {
  constructor(status: number, body: unknown, message: string, code = 'read_only_mount') {
    super(status, body, message, code);
    this.name = 'ReadOnlyMountError';
  }
}

/** 503 `commit_failed`. Always retryable; the SDK already retried a few times
 *  before surfacing it. */
export class CommitFailedError extends ServerError {
  readonly retryable: boolean;
  constructor(status: number, body: unknown, message: string, code = 'commit_failed',
              public readonly retryAfterSeconds?: number) {
    super(status, body, message, code);
    this.name = 'CommitFailedError';
    this.retryable = bodyField<boolean>(body, 'retryable') ?? true;
  }
}

/** 503 `volume_locked`. A volume the create mounts was locked by another
 *  operation past the lock timeout; nothing was created. Retry shortly. */
export class VolumeLockedError extends ServerError {
  readonly retryable = true;
  constructor(status: number, body: unknown, message: string, code = 'volume_locked',
              public readonly retryAfterSeconds?: number) {
    super(status, body, message, code);
    this.name = 'VolumeLockedError';
  }
}

/** Build the right error subclass for an HTTP status. Folds the API's `code`
 *  and human `error` message into the Error message so logs are actionable
 *  without unpacking `.body`. */
export function errorFromResponse(
  method: string, path: string, status: number, body: unknown,
  retryAfterSeconds?: number,
): PlatinumError {
  const o = (body && typeof body === 'object') ? body as Record<string, unknown> : undefined;
  const code = typeof o?.code === 'string' ? o.code : undefined;
  const detail = typeof o?.error === 'string' ? o.error
    : typeof o?.message === 'string' ? o.message
    : (typeof body === 'string' && body) ? body.slice(0, 300)
    : undefined;
  const message = `${method} ${path} → ${status}`
    + (code ? ` [${code}]` : '')
    + (detail ? `: ${detail}` : '');
  switch (code) {
    case 'volume_not_found': return new VolumeNotFoundError(status, body, message, code);
    case 'volume_exists':    return new VolumeExistsError(status, body, message, code);
    case 'volume_busy':      return new VolumeBusyError(status, body, message, code);
    case 'quota_exceeded':   return new QuotaExceededError(status, body, message, code);
    case 'read_only_mount':  return new ReadOnlyMountError(status, body, message, code);
    case 'volume_locked':    return new VolumeLockedError(status, body, message, code, retryAfterSeconds);
    case 'commit_failed':    return new CommitFailedError(status, body, message, code, retryAfterSeconds);
  }
  if (status === 400 || status === 422) return new ValidationError(status, body, message, code);
  if (status === 401) return new AuthenticationError(status, body, message, code);
  if (status === 403) return new ForbiddenError(status, body, message, code);
  if (status === 404) return new NotFoundError(status, body, message, code);
  if (status === 409) return new ConflictError(status, body, message, code);
  if (status === 429) return new RateLimitError(status, body, message, code, retryAfterSeconds);
  if (status >= 500) return new ServerError(status, body, message, code);
  return new PlatinumError(status, body, message, code);
}
