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

/** EXPERIMENTAL (Lix volume backend) — the barrier could not PROVE that a
 * commit reached the remote. The control plane answers 504 with
 * `lix_durability_unproven`; the SDK never resolves that as a durable write.
 * Unproven is not the same as lost: the commit may still land later. Re-run
 * the barrier to find out; do not report it as durable in the meantime. */
export class LixDurabilityUnprovenError extends PlatinumError {
  /** Always false. Present so a log line carries the verdict verbatim. */
  readonly proven = false as const;
  constructor(
    status: number, body: unknown, message: string,
    public readonly commitId?: string,
    public readonly elapsedMs?: number,
    public readonly reason?: string,
  ) {
    super(status, body, message, 'lix_durability_unproven');
    this.name = 'LixDurabilityUnprovenError';
  }
}

/** EXPERIMENTAL (Lix volume backend) — the operation is not supported by this
 * backend and was refused (HTTP 409 `lix_unsupported_operation`). It is a
 * refusal, never a silent no-op: nothing was written. */
export class LixUnsupportedOperationError extends ConflictError {
  constructor(status: number, body: unknown, message: string,
              public readonly operation?: string,
              public readonly reason?: string) {
    super(status, body, message, 'lix_unsupported_operation');
    this.name = 'LixUnsupportedOperationError';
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
  if (status === 400 || status === 422) return new ValidationError(status, body, message, code);
  if (status === 401) return new AuthenticationError(status, body, message, code);
  if (status === 403) return new ForbiddenError(status, body, message, code);
  if (status === 404) return new NotFoundError(status, body, message, code);
  if (status === 409) return new ConflictError(status, body, message, code);
  if (status === 429) return new RateLimitError(status, body, message, code, retryAfterSeconds);
  if (status >= 500) return new ServerError(status, body, message, code);
  return new PlatinumError(status, body, message, code);
}
