// Reading Platinum SDK errors without `instanceof`: a caller may pass a client
// built from their own copy of @platinum-dev/sdk, whose error classes are not
// the ones bundled into this package.

export interface ApiErrorInfo {
  status: number;
  code?: string;
  message: string;
  body: unknown;
}

const API_ERROR_NAMES = new Set([
  'PlatinumError', 'ValidationError', 'AuthenticationError', 'ForbiddenError', 'NotFoundError',
  'ConflictError', 'RateLimitError', 'ServerError', 'PlatinumTimeoutError', 'PlatinumConnectionError',
]);

/** The status/code of a Platinum SDK error, or undefined for anything else. */
export function apiError(e: unknown): ApiErrorInfo | undefined {
  if (!e || typeof e !== 'object') return undefined;
  const err = e as { name?: unknown; status?: unknown; code?: unknown; message?: unknown; body?: unknown };
  if (typeof err.status !== 'number' || typeof err.name !== 'string' || !API_ERROR_NAMES.has(err.name)) return undefined;
  return {
    status: err.status,
    code: typeof err.code === 'string' ? err.code : undefined,
    message: typeof err.message === 'string' ? err.message : String(e),
    body: err.body,
  };
}

/** A client-side timeout (the SDK's own deadline), not an API answer. */
export function isClientTimeout(e: unknown): boolean {
  return (e as { name?: unknown } | null)?.name === 'PlatinumTimeoutError';
}

/** The caller's AbortSignal cut the request. */
export function isCallerAbort(e: unknown): boolean {
  const err = e as { name?: unknown; message?: unknown } | null;
  return err?.name === 'PlatinumConnectionError' && typeof err.message === 'string' && err.message.includes('aborted by caller');
}

/** A sandbox in one of these states can never run again. */
export function isGoneState(state: unknown): boolean {
  return typeof state === 'string' && (state === 'deleted' || state === 'lost' || state === 'failed-provision');
}
