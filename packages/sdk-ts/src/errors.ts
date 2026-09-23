// Typed error hierarchy. `PlatinumError` stays the base class every SDK call
// can throw — existing `catch (e instanceof PlatinumError)` code keeps working —
// while subclasses let callers branch on the failure kind without parsing
// status codes:
//
//   try { await sbx.exec(['...']) }
//   catch (e) {
//     if (e instanceof NotFoundError)  ...   // sandbox gone
//     if (e instanceof RateLimitError) ...   // back off (the SDK never retries)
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

  /** The Idempotency-Key the failed request carried (volume lifecycle calls
   *  always send one, minted by the SDK when you pass none). When the outcome
   *  is unknown (a lost response, timeout or 5xx), resend the call with
   *  `{ idempotencyKey: err.idempotencyKey }` to recover the same operation. */
  idempotencyKey?: string;

  /** Set when a multipart upload fails: the session stays open until it
   *  expires, so calling `uploadMultipart` again with `resume: { uploadId }`
   *  (or the default `resume: 'auto'`) sends only the parts still missing. */
  uploadId?: string;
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
 *  operation already in progress). Inspect `.code` to branch. Volumes use
 *  `already_exists`, `in_use` (mounted, or a non-empty directory) and `busy`
 *  (not ready yet, or changed underneath: retry); a 412 from a conditional
 *  volume read (`If-Match`) is `busy` too. */
export class ConflictError extends PlatinumError {
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'ConflictError';
  }
}

/** 429 — rate limited. The SDK never auto-retries (by contract); back off
 *  using `retryAfterSeconds` when the server provided it. */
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

/** 503: temporarily unavailable (volume code `unavailable`). Safe to retry
 *  after `retryAfterSeconds` when the server sent one. */
export class ServiceUnavailableError extends ServerError {
  constructor(status: number, body: unknown, message: string, code?: string,
              public readonly retryAfterSeconds?: number) {
    super(status, body, message, code);
    this.name = 'ServiceUnavailableError';
  }
}

/** 413: a quota or size limit refused the request (volume code
 *  `quota_exceeded`). `limit` and `requested` are set when the API names them. */
export class QuotaExceededError extends PlatinumError {
  readonly limit?: number;
  readonly requested?: number;
  constructor(status: number, body: unknown, message: string, code?: string) {
    super(status, body, message, code);
    this.name = 'QuotaExceededError';
    const o = (body && typeof body === 'object') ? body as Record<string, unknown> : {};
    if (typeof o.limit === 'number') this.limit = o.limit;
    if (typeof o.requested === 'number') this.requested = o.requested;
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

/** A host has exhausted bounded same-operation recovery without proving a
 * completion or absence. The control-plane operation remains fenced; callers
 * must surface the attached safe operation record to an operator, not retry a
 * new mutation or assume rollback. */
export class JuicefsManualRecoveryRequiredError extends PlatinumError {
  constructor(public readonly operation: unknown) {
    super(0, operation, 'JuiceFS operation requires manual recovery; its lifecycle fence remains active', 'juicefs_manual_recovery_required');
    this.name = 'JuicefsManualRecoveryRequiredError';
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
  const retryAfter = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) ? retryAfterSeconds : undefined;
  if (status === 400 || status === 422 || status === 416) return new ValidationError(status, body, message, code);
  if (status === 401) return new AuthenticationError(status, body, message, code);
  if (status === 403) return new ForbiddenError(status, body, message, code);
  if (status === 404) return new NotFoundError(status, body, message, code);
  if (status === 409 || status === 412) return new ConflictError(status, body, message, code);
  if (status === 413 || code === 'quota_exceeded') return new QuotaExceededError(status, body, message, code);
  if (status === 429) return new RateLimitError(status, body, message, code, retryAfter);
  if (status === 503) return new ServiceUnavailableError(status, body, message, code, retryAfter);
  if (status >= 500) return new ServerError(status, body, message, code);
  return new PlatinumError(status, body, message, code);
}
