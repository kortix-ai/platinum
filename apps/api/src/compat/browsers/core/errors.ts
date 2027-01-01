// One error type for the browser-compat layer. A vendor router throws it; vendorApp turns it into
// the vendor's own error envelope (each vendor's `envelope`), with the status unchanged, so the
// vendor SDK raises its usual typed error (BadRequestError, NotFoundError, …) with our message.

import type { OptionalNativeField } from './types';

export type CompatErrorOpts = {
  /** Stable machine-readable reason: the native code, or one of the compat codes below. */
  code?: string;
  /** The vendor request field that caused it (Steel's `param`). */
  param?: string;
  /** Sent as Retry-After, and in envelopes that carry it. */
  retryAfterS?: number;
  /** A 5xx the SDK must not retry: the request already took effect (a release that deleted the
   *  browser and then failed its save). A retry would find the work done and report a success,
   *  hiding the failure. Sent as x-should-retry: false, which Stainless SDKs obey. */
  final?: boolean;
};

export class BrowserCompatError extends Error {
  readonly code: string;
  readonly param?: string;
  readonly retryAfterS?: number;
  readonly final: boolean;
  constructor(readonly status: number, message: string, opts: CompatErrorOpts = {}) {
    super(message);
    this.name = 'BrowserCompatError';
    this.code = opts.code ?? codeForStatus(status);
    this.param = opts.param;
    this.retryAfterS = opts.retryAfterS;
    this.final = opts.final ?? false;
  }
}

/** A native create refused a field only a newer native API serves (types.ts OPTIONAL_NATIVE_FIELDS). */
export class NativeFieldUnsupported extends Error {
  constructor(readonly fields: OptionalNativeField[], readonly nativeMessage: string) {
    super(`the native API does not serve ${fields.join(', ')} yet`);
    this.name = 'NativeFieldUnsupported';
  }
}

export const UNSUPPORTED = 'unsupported_parameter';

/** A vendor field asking for something Platinum cannot do. Never a silent no-op: always a 400. */
export function unsupported(param: string, why: string): BrowserCompatError {
  return new BrowserCompatError(400, `${param} is not supported on Platinum: ${why}`, { code: UNSUPPORTED, param });
}

export function badRequest(message: string, param?: string): BrowserCompatError {
  return new BrowserCompatError(400, message, { code: 'bad_request', param });
}

export function notFound(what = 'session'): BrowserCompatError {
  return new BrowserCompatError(404, `${what} not found`, { code: 'not_found' });
}

function codeForStatus(status: number): string {
  if (status === 400) return 'bad_request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate_limited';
  if (status === 503) return 'unavailable';
  return status >= 500 ? 'internal_error' : 'error';
}

const REASONS: Record<number, string> = {
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 409: 'Conflict', 410: 'Gone', 413: 'Payload Too Large', 422: 'Unprocessable Entity',
  429: 'Too Many Requests', 500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway',
  503: 'Service Unavailable', 504: 'Gateway Timeout',
};
export const reasonPhrase = (status: number): string => REASONS[status] ?? (status >= 500 ? 'Internal Server Error' : 'Error');
