// Keep a database outage recognisable after Better Auth has handled it.
//
// THE PROBLEM
// `/api/auth/get-session` wraps its whole body in one try/catch
// (better-auth/dist/api/routes/session.mjs). Anything that is not already an
// APIError is logged and replaced:
//
//     } catch (error) {
//       if (isAPIError(error)) throw error;
//       ctx.context.logger.error("INTERNAL_SERVER_ERROR", error);
//       throw APIError.from("INTERNAL_SERVER_ERROR", BASE_ERROR_CODES.FAILED_TO_GET_SESSION);
//     }
//
// and `APIError.from` (@better-auth/core/dist/error/index.mjs) builds the new
// error from the ERROR-CODE DESCRIPTOR, not from what was thrown:
//
//     static from(status, error) {
//       return new APIError(status, { message: error.message, code: error.code });
//     }
//
// The original is dropped on the floor. Not moved to `cause` — dropped. So a
// `53300 too_many_connections` raised by the session read reaches our caller as
// a plain `APIError { statusCode: 500, body.code: 'FAILED_TO_GET_SESSION' }`
// with no `code` and no `cause`, auth.ts's infrastructure predicate says "not
// infrastructure", and the catch there returns null — which is 401, which is a
// browser signing the user out mid-outage. That is exactly the outcome
// server.ts's AuthUnavailableError branch exists to prevent.
//
// WHY WE DO NOT JUST MATCH ON `FAILED_TO_GET_SESSION`
// Because the same error is what a hostile cookie produces. A request carrying
// `better-auth.session_data=%%%` makes `base64Url.decode` throw inside that try
// and comes out as a byte-identical 500/FAILED_TO_GET_SESSION. Treating the
// wrapper itself as "the database is down" would let any anonymous caller mint
// 503s from the control plane and drown the signal this is meant to raise.
// Verified against better-auth 1.6.24; see auth.dbwrapped.test.ts.
//
// THE FIX
// Answer where the information still exists. The database adapter is the only
// thing in that try that talks to Postgres, so it is the last place a SQLSTATE
// is still attached. When a call through it fails with an error the application
// cannot cause, we re-raise it as an APIError — and Better Auth's own catch
// contractually rethrows an APIError untouched (`if (isAPIError(error)) throw
// error`). The wrapper never gets built, the original travels along as `cause`,
// and every existing classifier keeps working because dbErrors.ts walks causes.
//
// Everything else is rethrown exactly as thrown: a unique-violation, a bad
// credential, a bug in our schema mapping all stay what they were.

import { APIError } from 'better-auth/api';
import { isDbOutcomeUnknownError, isInfrastructureDbError, DB_UNAVAILABLE_CODE } from '../dbErrors';

export { DB_UNAVAILABLE_CODE };

/**
 * True for the APIError this module raises. The `cause` carries the original
 * driver error, so callers that only need "is this infrastructure" should keep
 * using `isInfrastructureDbError` — this is for code that wants the distinction.
 */
export function isDbUnavailableApiError(err: unknown): boolean {
  const e = err as { name?: string; body?: { code?: string } } | null | undefined;
  return e?.name === 'APIError' && e?.body?.code === DB_UNAVAILABLE_CODE;
}

/**
 * Socket-level failures, which only count BECAUSE WE ARE INSIDE THE ADAPTER.
 *
 * `ECONNREFUSED` is what a stopped Postgres or a stopped pooler actually
 * produces — postgres.js passes the socket error straight through, so there is
 * no SQLSTATE to classify and the general predicate correctly says nothing. The
 * most ordinary outage there is therefore invisible to it.
 *
 * Deliberately NOT promoted into dbErrors.ts. That predicate also decides what
 * the request boundary answers for every other outbound call, and an
 * ECONNREFUSED to a misconfigured internal URL is a configuration bug that
 * should stay a loud 500 rather than becoming a quiet retryable 503. Here the
 * provenance removes the ambiguity: this call went to the auth database and
 * nowhere else.
 */
const SOCKET_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENETDOWN', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT',
]);

function isAdapterInfrastructureFailure(err: unknown): boolean {
  // A write the global database may have applied (db/breaker.ts) is not a
  // retryable 503: sending it again could apply it twice.
  if (isDbOutcomeUnknownError(err)) return false;
  if (isInfrastructureDbError(err)) return true;
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && SOCKET_CODES.has(code);
}

function asApiError(err: unknown): unknown {
  if (!isAdapterInfrastructureFailure(err)) return err;
  // 503, not 500: the work can be retried and nothing about the caller was
  // wrong.
  const api = new APIError('SERVICE_UNAVAILABLE', {
    code: DB_UNAVAILABLE_CODE,
    message: 'auth database unavailable',
  });
  // `cause` is what makes this classifiable downstream — without it we would be
  // reproducing the very erasure this module exists to undo. Attached to the
  // ERROR and deliberately not to `body`: better-call serialises `body` into the
  // HTTP response, and a driver error carries the failing SQL and the server's
  // own diagnostics. Non-enumerable so a stray JSON.stringify of the error
  // cannot put it on the wire either.
  Object.defineProperty(api, 'cause', { value: err, enumerable: false, configurable: true, writable: true });
  return api;
}

/**
 * Wrap a Better Auth adapter factory so infrastructure failures survive the
 * library's error handling.
 *
 * A Proxy rather than a hand-copied method list: the adapter surface
 * (`create`/`findOne`/`findMany`/`update`/`updateMany`/`delete`/`deleteMany`/
 * `count`/`transaction`/`createSchema`/…) grows between releases, and a list
 * that has to be kept current fails silently in the direction that matters —
 * an unwrapped method is an unclassified outage.
 */
export function surfaceInfrastructureFailures<F extends (...args: never[]) => unknown>(factory: F): F {
  return ((...factoryArgs: never[]) => {
    const adapter = factory(...factoryArgs) as Record<string | symbol, unknown>;
    return new Proxy(adapter, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          try {
            const out = (value as (...a: unknown[]) => unknown).apply(target, args);
            // Adapter methods are async; a rejected promise is the normal
            // failure path and a synchronous throw is the rare one. Handle both
            // rather than assuming.
            if (out instanceof Promise) return out.catch((e: unknown) => { throw asApiError(e); });
            return out;
          } catch (e) {
            throw asApiError(e);
          }
        };
      },
    });
  }) as unknown as F;
}
