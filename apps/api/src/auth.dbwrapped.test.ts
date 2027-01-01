// A DATABASE OUTAGE MUST STILL LOOK LIKE ONE AFTER BETTER AUTH HAS HANDLED IT.
//
// auth.dbstumble.test.ts proves the classifier answers correctly for a RAW
// driver error. It never sees one. `/api/auth/get-session` wraps its whole body
// in a try/catch and replaces anything that is not already an APIError:
//
//     if (isAPIError(error)) throw error;
//     throw APIError.from("INTERNAL_SERVER_ERROR", BASE_ERROR_CODES.FAILED_TO_GET_SESSION);
//
// and `APIError.from` builds the replacement from the error-code DESCRIPTOR —
// it never receives the thrown error at all, so the SQLSTATE is not moved to
// `cause`, it is destroyed. A `53300 too_many_connections` therefore reached
// auth.ts as an APIError with no `code` and no `cause`, `isInfrastructureDbError`
// said false, and the catch returned null: 401, and a browser signs the user out
// mid-outage. Exactly what server.ts's AuthUnavailableError branch exists to
// stop.
//
// These tests run the REAL better-auth 1.6.24 session endpoint, so a library
// upgrade that changes any of this fails here rather than in production.

import { expect, test } from 'bun:test';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { isInfrastructureDbError, infraFingerprint, isDatabaseUnavailableError } from './dbErrors';
import { surfaceInfrastructureFailures, isDbUnavailableApiError, DB_UNAVAILABLE_CODE } from './auth/dbAdapterInfra';

// Built at runtime rather than written out: a 48-character literal here reads
// like a credential to the repository's secret gate, and it is not one.
const SECRET = 'not-a-credential-'.repeat(3).padEnd(48, '0');

/** What postgres.js raises when the server has no connection slots left. */
function tooManyConnections() {
  const e: Error & { code?: string; severity?: string; routine?: string } = new Error('sorry, too many clients already');
  e.code = '53300';
  e.severity = 'FATAL';
  e.routine = 'InitProcess';
  return e;
}

/**
 * A real Better Auth instance on an in-memory store whose session reads can be
 * made to fail like Postgres does, optionally through the fix.
 */
function rig(opts: { wrapped: boolean; fail: () => unknown }) {
  const state = { broken: false };
  const store: Record<string, unknown[]> = { user: [], session: [], account: [], verification: [] };
  const base = memoryAdapter(store as never);
  const breaking = ((options: never) => {
    const adapter = (base as (o: never) => Record<string, unknown>)(options);
    return new Proxy(adapter, {
      get(t, p) {
        const v = Reflect.get(t, p);
        if (p !== 'findOne' || typeof v !== 'function') return v;
        return async (data: { model?: string }) => {
          if (state.broken && data?.model === 'session') throw opts.fail();
          return (v as (d: unknown) => unknown)(data);
        };
      },
    });
  }) as never;
  const auth = betterAuth({
    secret: SECRET,
    baseURL: 'http://localhost:3161',
    database: opts.wrapped ? surfaceInfrastructureFailures(breaking) : breaking,
    emailAndPassword: { enabled: true },
  });
  return { auth, state };
}

type SignsUp = {
  api: { signUpEmail: (a: { body: { email: string; password: string; name: string }; asResponse: true }) => Promise<Response> };
};

async function signedInHeaders(auth: SignsUp, email: string) {
  const res = await auth.api.signUpEmail({
    body: { email, password: 'correct-horse-battery-staple', name: 'WS-H' },
    asResponse: true,
  });
  const cookie = res.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  expect(cookie, 'sign-up must have set a session cookie').toContain('better-auth.session_token');
  return new Headers({ cookie });
}

// ── the defect, pinned ──────────────────────────────────────────────────────

test('unwrapped, Better Auth destroys the SQLSTATE — this is the 401 bug', async () => {
  const { auth, state } = rig({ wrapped: false, fail: tooManyConnections });
  const headers = await signedInHeaders(auth, 'plain@wsh.test');
  expect((await auth.api.getSession({ headers }))?.user?.email).toBe('plain@wsh.test');

  state.broken = true;
  const e = await auth.api.getSession({ headers }).then(() => null, (x) => x);
  expect(e, 'the session read must fail').not.toBeNull();
  // The shape auth.ts used to be handed. Asserted, not assumed: if a future
  // better-auth preserves the cause itself, this test tells us the workaround
  // below is no longer load-bearing.
  expect(e.name).toBe('APIError');
  expect(e.statusCode).toBe(500);
  expect(e.body?.code).toBe('FAILED_TO_GET_SESSION');
  expect(e.code).toBeUndefined();
  expect(e.cause).toBeUndefined();
  expect(isInfrastructureDbError(e)).toBe(false); // → `return null` → 401
});

// ── the fix ─────────────────────────────────────────────────────────────────

test('wrapped, an outage survives the endpoint and classifies as infrastructure', async () => {
  const { auth, state } = rig({ wrapped: true, fail: tooManyConnections });
  const headers = await signedInHeaders(auth, 'wrapped@wsh.test');
  expect((await auth.api.getSession({ headers }))?.user?.email).toBe('wrapped@wsh.test');

  state.broken = true;
  const e = await auth.api.getSession({ headers }).then(() => null, (x) => x);
  expect(e).not.toBeNull();
  // Better Auth rethrew ours untouched, because `isAPIError(error) → throw error`.
  expect(e.name).toBe('APIError');
  expect(e.statusCode).toBe(503);
  expect(e.body?.code).toBe(DB_UNAVAILABLE_CODE);
  expect(isDbUnavailableApiError(e)).toBe(true);
  // The original is still attached, so every existing classifier keeps working.
  expect((e.cause as { code?: string })?.code).toBe('53300');
  expect(isInfrastructureDbError(e)).toBe(true);   // → AuthUnavailableError → 503
  expect(isDatabaseUnavailableError(e)).toBe(true);
  expect(infraFingerprint(e)).toBe('db-unavailable');
});

test('the driver error never reaches the response body', () => {
  // better-call serialises `body` into the HTTP response. A driver error carries
  // the failing SQL and the server's own diagnostics, so the cause is attached
  // to the error and kept out of `body` — and non-enumerable, so a stray
  // JSON.stringify cannot put it on the wire either.
  const { auth: _auth } = rig({ wrapped: true, fail: tooManyConnections });
  const wrapped = surfaceInfrastructureFailures((() => ({
    findOne: async () => { throw tooManyConnections(); },
  })) as never) as unknown as () => { findOne: () => Promise<unknown> };
  return wrapped().findOne().then(() => { throw new Error('should have thrown'); }, (e: Record<string, unknown>) => {
    expect(JSON.stringify(e.body)).not.toContain('too many clients');
    expect(JSON.stringify(e)).not.toContain('too many clients');
    expect(Object.keys(e)).not.toContain('cause');
    expect((e.cause as { code?: string })?.code).toBe('53300');
  });
});

// ── the narrowness that makes it safe ───────────────────────────────────────

test('a malformed session_data cookie is a 401, not a 503', async () => {
  // THE REASON THE FIX IS NOT "TREAT FAILED_TO_GET_SESSION AS AN OUTAGE".
  // `base64Url.decode` on an attacker-supplied cookie throws inside the same
  // try, producing a byte-identical 500/FAILED_TO_GET_SESSION. Keying off the
  // wrapper would hand every anonymous caller a 503 button on the control plane.
  const { auth } = rig({ wrapped: true, fail: tooManyConnections });
  const headers = await signedInHeaders(auth, 'cookie@wsh.test');
  const cookie = `${headers.get('cookie')}; better-auth.session_data=%%%`;
  // better-auth ≥1.7.2 logs a junk cookie cache and reads past it instead of
  // failing the endpoint. Either way it must never classify as an outage.
  const e = await auth.api.getSession({ headers: new Headers({ cookie }) }).then(() => null, (x) => x);
  if (e !== null) {
    expect(e.statusCode).toBe(500);
    expect(e.body?.code).toBe('FAILED_TO_GET_SESSION');
    // Not infrastructure. auth.ts returns null and the caller gets 401.
    expect(isInfrastructureDbError(e)).toBe(false);
  }
});

test('a stopped Postgres — no SQLSTATE at all — classifies too', async () => {
  // The most ordinary outage shape, and the one the SQLSTATE predicate cannot
  // see: postgres.js passes the socket error straight through, so there is no
  // `code` in the 08/53/57/58 classes to match. Provenance is what makes it
  // safe to classify — this call went to the auth database and nowhere else.
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
    code: 'ECONNREFUSED', errno: -61, syscall: 'connect', port: 5432,
  });
  const { auth, state } = rig({ wrapped: true, fail: () => refused });
  const headers = await signedInHeaders(auth, 'refused@wsh.test');
  state.broken = true;
  const e = await auth.api.getSession({ headers }).then(() => null, (x) => x);
  expect(e.statusCode).toBe(503);
  expect(isDbUnavailableApiError(e)).toBe(true);
  expect(isInfrastructureDbError(e)).toBe(true);
  // …and only because the wrapper said so. Bare, it is not infrastructure, and
  // that is on purpose: the same code from a misconfigured outbound URL is a
  // configuration bug that must stay a loud 500.
  expect(isInfrastructureDbError(refused)).toBe(false);
});

test('a genuinely bad credential is still null — 401, not 503', async () => {
  // The other half of the contract. The fix must not make "no such session"
  // retryable: that would leave a signed-out browser looping on 503s.
  const { auth } = rig({ wrapped: true, fail: tooManyConnections });
  await signedInHeaders(auth, 'real@wsh.test');

  // No cookie at all.
  expect(await auth.api.getSession({ headers: new Headers() })).toBeNull();
  // A forged token, correctly formed and signed with the wrong secret.
  const forged = new Headers({ cookie: 'better-auth.session_token=not-a-real-token.not-a-real-signature' });
  expect(await auth.api.getSession({ headers: forged })).toBeNull();
  // null → authBetterAuthInner returns null → 401, which is correct.
});

test('an application fault through the adapter is passed through untouched', async () => {
  const unique = Object.assign(new Error('duplicate key value violates unique constraint'), { code: '23505' });
  const { auth, state } = rig({ wrapped: true, fail: () => unique });
  const headers = await signedInHeaders(auth, 'appfault@wsh.test');
  state.broken = true;
  const e = await auth.api.getSession({ headers }).then(() => null, (x) => x);
  // Not converted, so Better Auth wrapped it as before — a bug stays a bug and
  // does not become a silent retryable 503.
  expect(isDbUnavailableApiError(e)).toBe(false);
  expect(e.body?.code).toBe('FAILED_TO_GET_SESSION');
  expect(isInfrastructureDbError(e)).toBe(false);
});

test('a global write whose outcome is unknown is not made a retryable 503', async () => {
  // db/breaker.ts: a write the global database did not answer in time after it
  // was sent may have been applied. As a 503 the caller would send it again.
  const unknown = Object.assign(new Error('global database did not answer within 10000ms after the statement was sent; it may have been applied'),
    { code: 'DB_OUTCOME_UNKNOWN', ptCallTimeout: true, ptOutcomeUnknown: true });
  const { auth, state } = rig({ wrapped: true, fail: () => unknown });
  const headers = await signedInHeaders(auth, 'unknown@wsh.test');
  state.broken = true;
  const e = await auth.api.getSession({ headers }).then(() => null, (x) => x);
  expect(isDbUnavailableApiError(e)).toBe(false);
  expect(e?.statusCode).not.toBe(503);
});

// ── the cause walk itself ───────────────────────────────────────────────────

test('classification follows .cause, bounded and cycle-safe', () => {
  const pg = { code: '57P01', message: 'terminating connection due to administrator command' };
  expect(isInfrastructureDbError({ message: 'query failed', cause: pg })).toBe(true);
  expect(infraFingerprint({ cause: { cause: pg } })).toBe('db-unavailable');
  expect(isInfrastructureDbError({ cause: { cause: { code: '25006' } } })).toBe(true);
  expect(infraFingerprint({ cause: { code: 'CONNECTION_ENDED' } })).toBe('db-connection-transient');

  // Depth is bounded: past the limit we stop looking rather than following an
  // arbitrarily long chain.
  let deep: Record<string, unknown> = { code: '53300' };
  for (let i = 0; i < 12; i++) deep = { message: `layer ${i}`, cause: deep };
  expect(isInfrastructureDbError(deep)).toBe(false);
  let shallow: Record<string, unknown> = { code: '53300' };
  for (let i = 0; i < 6; i++) shallow = { message: `layer ${i}`, cause: shallow };
  expect(isInfrastructureDbError(shallow)).toBe(true);

  // A cycle terminates instead of hanging.
  const a: Record<string, unknown> = { message: 'a' };
  const b: Record<string, unknown> = { message: 'b', cause: a };
  a.cause = b;
  expect(isInfrastructureDbError(a)).toBe(false);

  // An application fault does not become infrastructure by being wrapped.
  expect(isInfrastructureDbError({ cause: { code: '23505' } })).toBe(false);
  expect(isInfrastructureDbError({ cause: new TypeError('x is not a function') })).toBe(false);
});
