// A DATABASE STUMBLE MUST NOT LOG A USER OUT.
//
// server.ts answers AuthOverloadedError before the auth branch, and says why in
// its own words: "an overloaded CP is not an unauthorized caller, and answering
// 401 would log users out and make host agents discard credentials during a load
// spike." That covers the semaphore. auth.ts names the remaining hazard two
// functions above the one that has it — "that catch turns any error into null
// (= 401)" — and solves it for the acquire by moving it outside the try. The
// DATABASE half stayed inside: the catch at the end of authBetterAuthInner
// returned null for any failure, so a starved pool, a reaped pooler connection,
// a failover or a statement_timeout reached a signed-in dashboard user as
// `401 unauthorized`, which a browser handles by signing them out.
//
// Scope, stated because it bounds the fix: the API-key path (authenticateInner)
// has no catch blocks at all, so this affected better-auth SESSION users. Its
// infrastructure errors instead arrived at the request boundary as raw database
// errors, where only two narrow classes were recognised and the rest became
// unhandled 500s.

import { expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isDatabaseUnavailableError, isInfrastructureDbError, infraFingerprint,
  isReadOnlyDbError, isTransientDbConnectionError,
} from './dbErrors';
import { AuthUnavailableError } from './authSemaphore';

// SQLSTATEs a real Postgres or pooler produces when it cannot serve the work.
const INFRA: Array<[string, string]> = [
  ['08006', 'connection_failure'],
  ['08003', 'connection_does_not_exist'],
  ['08001', 'sqlclient_unable_to_establish_sqlconnection'],
  ['53300', 'too_many_connections'],
  ['53200', 'out_of_memory'],
  ['57014', 'query_canceled — what a server-side statement_timeout produces'],
  ['57P01', 'admin_shutdown'],
  ['57P03', 'cannot_connect_now'],
  ['58030', 'io_error'],
];

// Errors the application really did cause, or that really do mean the caller is
// wrong. None of these may be re-labelled as infrastructure: doing so would turn
// a genuine bug into a silent retryable 503.
const NOT_INFRA: Array<[string, string]> = [
  ['23505', 'unique_violation'],
  ['22P02', 'invalid_text_representation — echoes caller input'],
  ['42P01', 'undefined_table — a bug in our SQL'],
  ['42P18', 'indeterminate_datatype — the uncast jsonb parameter bug'],
  ['28P01', 'invalid_password — a real credential failure'],
  ['40001', 'serialization_failure — retried at the transaction, not the request'],
];

test('the connection, resource, intervention and system classes are infrastructure', () => {
  for (const [code, what] of INFRA) {
    expect(isDatabaseUnavailableError({ code }), `${code} (${what}) must read as infrastructure`).toBe(true);
    expect(isInfrastructureDbError({ code })).toBe(true);
    expect(infraFingerprint({ code })).toBe('db-unavailable');
  }
});

test('application faults and real credential failures are NOT infrastructure', () => {
  for (const [code, what] of NOT_INFRA) {
    expect(isDatabaseUnavailableError({ code }), `${code} (${what}) must NOT read as infrastructure`).toBe(false);
    expect(isInfrastructureDbError({ code })).toBe(false);
  }
  // Nothing without a SQLSTATE is promoted either — a TypeError in our own code
  // is a bug, and dressing it as "retry, infrastructure" hides it.
  expect(isDatabaseUnavailableError(new TypeError('x is not a function'))).toBe(false);
  expect(isDatabaseUnavailableError({ code: 'banana' })).toBe(false);
  expect(isDatabaseUnavailableError(null)).toBe(false);
});

test('the older two classes still classify, through the one shared predicate', () => {
  // One definition, so the request path, the auth path and the workers cannot
  // drift about what counts as infrastructure — the drift is the defect.
  const readOnly = { code: '25006' };
  const dropped = { code: 'CONNECTION_ENDED' };
  expect(isReadOnlyDbError(readOnly)).toBe(true);
  expect(isTransientDbConnectionError(dropped)).toBe(true);
  expect(isInfrastructureDbError(readOnly)).toBe(true);
  expect(isInfrastructureDbError(dropped)).toBe(true);
  expect(infraFingerprint(readOnly)).toBe('db-read-only');
  expect(infraFingerprint(dropped)).toBe('db-connection-transient');
});

test('AuthUnavailableError carries its cause and is not mistakable for a credential', () => {
  const cause = { code: '53300', message: 'too many connections' };
  const e = new AuthUnavailableError(cause);
  expect(e.code).toBe('auth_unavailable');
  expect(e.name).toBe('AuthUnavailableError');
  expect(e.cause).toBe(cause);
  // It is an Error, never a value a caller could read as "authenticated" or as
  // "no such credential" — the same fail-closed-by-construction property
  // AuthOverloadedError has.
  expect(e).toBeInstanceOf(Error);
});

// ── source guards ───────────────────────────────────────────────────────────
// The two decisions live at module scope in files that bind ports and open pools
// on import. Pin them by source.

test('the session resolver re-raises infrastructure instead of returning null', () => {
  const AUTH = readFileSync(join(import.meta.dir, 'auth.ts'), 'utf8');
  const i = AUTH.indexOf('async function authBetterAuthInner');
  expect(i, 'authBetterAuthInner must still exist').toBeGreaterThan(-1);
  const fn = AUTH.slice(i);
  const c = fn.indexOf('} catch (e: any) {');
  expect(c, 'the catch that turns any error into null must still be found').toBeGreaterThan(-1);
  const block = fn.slice(c, c + 1800);
  expect(block).toContain('isInfrastructureDbError(e)');
  expect(block).toContain('throw new AuthUnavailableError(e)');
  // The throw must come BEFORE the return null, or the null wins.
  expect(block.indexOf('throw new AuthUnavailableError')).toBeLessThan(block.indexOf('return null'));
});

test('the request boundary answers 503 for it, before the auth branch', () => {
  // The request-boundary mapping lives in apiOnError.ts (server.ts and the
  // compat dispatcher both install it).
  const SERVER = readFileSync(join(import.meta.dir, 'apiOnError.ts'), 'utf8');
  const unavailable = SERVER.indexOf('err instanceof AuthUnavailableError');
  const authBranch = SERVER.indexOf("const isAuth = m === 'auth';");
  expect(unavailable, 'the AuthUnavailableError branch must exist').toBeGreaterThan(-1);
  expect(authBranch).toBeGreaterThan(-1);
  // Ordering is the whole point: after the auth branch it would never be
  // reached, and the user would be logged out anyway.
  expect(unavailable).toBeLessThan(authBranch);
  expect(SERVER.slice(unavailable, authBranch)).toContain("code: 'auth_unavailable'");
  expect(SERVER.slice(unavailable, authBranch)).toContain('503');
});

test('the API-key path gets the same answer through the request boundary', async () => {
  // authenticateInner has no catch blocks, so its infrastructure errors arrive
  // raw. Before this they matched only two narrow classes and everything else
  // became an unhandled 500 during a pool stumble.
  // The request-boundary mapping lives in apiOnError.ts (server.ts and the
  // compat dispatcher both install it). It binds no port and opens no pool on
  // import, so it is driven here rather than pinned by its text: a raw database
  // error thrown where the API-key path would throw it answers 503 `unavailable`,
  // and is reported. The same holds on a create the request is tracking
  // (createCommit.ts), which only adds `retryable` when nothing was saved.
  const { Hono } = await import('hono');
  const { apiOnError } = await import('./apiOnError');
  const { trackCreateCommit } = await import('./createCommit');
  const observability = await import('./observability');
  const reported = spyOn(observability, 'captureException').mockImplementation((() => {}) as any);
  try {
    for (const [sqlstate] of INFRA) {
      if (!isDatabaseUnavailableError({ code: sqlstate })) continue;   // the read-only class answers in its own branch
      for (const tracked of [false, true]) {
        const app = new Hono();
        app.post('/v1/x', (c) => {
          if (tracked) trackCreateCommit(c as any);
          throw Object.assign(new Error(`stumble ${sqlstate}`), { code: sqlstate });
        });
        app.onError(apiOnError);
        const res = await app.request('/v1/x', { method: 'POST' });
        const body = await res.json() as any;
        expect([sqlstate, tracked, res.status, body.code]).toEqual([sqlstate, tracked, 503, 'unavailable']);
      }
    }
    // Reported, not swallowed. A 503 nobody sees is worse than a 500 that pages.
    expect(reported).toHaveBeenCalled();
  } finally { reported.mockRestore(); }
});
