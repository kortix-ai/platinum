// The API's request-boundary error mapping, shared by every Hono app that
// answers API callers directly. server.ts installs it on the main app; the
// compat dispatcher (compat/core/dispatch.ts) runs the native sandboxes route
// in-process through its OWN Hono app, which app.onError never sees, so it
// installs the same function. Without that, a native validator's ZodError
// reached a Daytona/E2B caller as Hono's default 500 instead of native's 400
// (giga C3, 2026-10-16).

import { BodyBudgetExhausted } from './bodyBudget';
import type { AuthCtx } from './auth';
import { AuthOverloadedError, AuthUnavailableError } from './authSemaphore';
import { brakeShed, shedRetryAfterSeconds } from './sheddingBrake';
import { captureException } from './observability';
import { isDbOutcomeUnknownError, isPostgresClientFailure, isReadOnlyDbError, isDatabaseUnavailableError, isTransientDbConnectionError } from './dbErrors';
import { maybeLogDbBlockers } from './dbBlockers';
import { createNotSent } from './createCommit';
import { isRpcReplyTooLarge } from './api/guestFileErrors';

// ASYNC. The overload branch below awaits the shed brake; Hono resolves a
// promise returned from onError exactly as it does from a handler.
// A database failure answered 503 `unavailable`. On a tracked create that has
// sent nothing that can keep it (createCommit.ts: the drop came before its
// COMMIT), the transaction rolled back and the same request is safe to send
// again: said so, in the header and the body, which is what the SDKs act on for
// a create (they no longer re-send an unmarked one: it can be a COMMIT that
// landed with its acknowledgement lost). Anything else answers as before.
// `fromDb`: the failure is the database's for certain (a SQLSTATE, or the Postgres
// client's own connection code), not a runtime socket error some other connection
// of the request could have raised.
function dbUnavailable(c: any, error: string, fromDb = true): Response {
  if (fromDb && createNotSent(c)) {
    c.header('Should-Retry', 'true');
    return c.json({ error: `${error} (before the create was saved)`, code: 'unavailable', retryable: true }, 503);
  }
  return c.json({ error, code: 'unavailable' }, 503);
}

export async function apiOnError(err: any, c: any): Promise<Response> {
  // Statement timeout / lock timeout: snapshot what was blocking (background,
  // rate-limited, never throws).
  maybeLogDbBlockers(err);
  const path = (() => { try { return new URL(c.req.url).pathname; } catch { return c.req.path ?? '?'; } })();
  if (err?.name === 'ZodError') {
    // All 400-class responses now share the same shape: {error, code, ...}.
    // The top-level `error` is a human-readable rendering of the FIRST issue
    // ("disk_gb: Number must be less than or equal to 100") rather than a
    // generic "invalid request body" — one choke point covers every .parse()
    // route. `issues` keeps the full per-field zod detail for programmatic use.
    const first = err.issues?.[0];
    const field = first?.path?.length ? first.path.join('.') : '';
    const msg = first ? (field ? `${field}: ${first.message}` : first.message) : 'invalid request body';
    return c.json({ error: msg, code: 'bad_request', issues: err.issues ?? null }, 400);
  }
  // The in-memory body budget (bodyBudget.ts) is full: a large guest reply or
  // body could not be admitted in time. Nothing was buffered; retry shortly.
  // (exec answers its own 504 first: its command already ran, so it must not
  // invite a blind retry.)
  if (err instanceof BodyBudgetExhausted) {
    c.header('retry-after', String(err.retryAfterS));
    return c.json({ error: 'control plane is at its in-memory body budget, retry shortly', code: err.code, retry_after_s: err.retryAfterS }, 503);
  }
  // A guest reply over the 16 MiB RPC frame cap (invmAgent.ts RpcReplyTooLarge)
  // that its route did not answer itself (exec, run-code and files/list do):
  // files/find, grep and replace. The guest answered and the answer does not
  // fit, so this is the caller's request being too big for one call, never a
  // 500 or a "retry". Matched by name or text (guestFileErrors.ts), so this
  // module stays free of invmAgent's imports.
  if (isRpcReplyTooLarge(err)) {
    const maxBytes = Number.isSafeInteger(err?.maxBytes) ? err.maxBytes : 16 * 1024 * 1024;
    return c.json({
      error: `the sandbox's answer is larger than the ${maxBytes / (1024 * 1024)} MiB one call can return; narrow the request (a smaller path, a lower max)`,
      code: 'reply_too_large',
      max_bytes: maxBytes,
    }, 413);
  }
  // An over-cap JSON body (jsonBodyCap.ts): refused before it was parsed.
  if (err?.name === 'JsonBodyTooLargeError') {
    return c.json({ error: 'request body too large', code: 'payload_too_large', max_bytes: err.maxBytes }, 413);
  }
  // Bun / SyntaxError from c.req.json() on bad payload — caller's bug, not ours.
  const m = String(err?.message || err);
  if (err?.name === 'SyntaxError' || m.startsWith('JSON Parse error') || m.startsWith('Unexpected token')) {
    return c.json({ error: 'invalid JSON body', detail: m.slice(0, 200), code: 'bad_request' }, 400);
  }
  // Auth concurrency shed. MUST be checked before the auth branch below: an
  // overloaded CP is not an unauthorized caller, and answering 401 would log
  // users out and make host agents discard credentials during a load spike.
  //
  // BRAKED. This refusal used to be answered in about a millisecond, and a
  // client refused in a millisecond retries in a millisecond — so the refusal
  // rate was set by how fast this process could refuse, which is very fast.
  // Driven at concurrency 64 the generator reached 10,331 rps against 23,452
  // shed 503s while the cgroup went 0.23 -> 5.45 GB in four seconds and was
  // OOM-killed. Concurrency 48 — a total wedge, zero successes — did not OOM,
  // because nothing was churning. The faster it shed, the faster it died.
  // sheddingBrake.ts holds the refusal for a jittered interval (bounded, so the
  // brake cannot become the memory problem itself) and hands back a Retry-After
  // spread over a window rather than a constant every client honours in the
  // same millisecond. The semaphore slot is already released here; nothing is
  // held while the brake runs.
  if (err instanceof AuthOverloadedError || err?.name === 'AuthOverloadedError') {
    await brakeShed();
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({ error: 'overloaded, retry', code: 'overloaded' }, 503);
  }
  // THE CREDENTIAL COULD NOT BE CHECKED, which is not the same statement as
  // "the credential is bad" — and answering 401 for it logs dashboard users out
  // and makes host agents discard credentials, exactly as the overload branch
  // above says. Same placement and same reason: BEFORE the auth branch.
  //
  // The session resolver raises this; the API-key path has no catch at all, so
  // its infrastructure errors arrive as raw database errors and are handled by
  // the classes below. Both end at 503 with a Retry-After, never at 401.
  if (err instanceof AuthUnavailableError || err?.name === 'AuthUnavailableError') {
    const cause = (err as AuthUnavailableError).cause as any;
    console.warn(`[server] ${c.req.method} ${path} auth could not reach the database ` +
      `(${cause?.code ?? String(cause?.message ?? cause).slice(0, 64)}) → 503, not 401`);
    try { captureException(cause ?? err, { method: c.req.method, path, authUnavailable: true }); }
    catch { /* enrichment must never mask the original error */ }
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return c.json({
      error: 'could not verify your credentials right now — the database is unavailable, retry',
      code: 'auth_unavailable',
    }, 503);
  }
  const isAuth = m === 'auth';
  if (isAuth) return c.json({ error: 'unauthorized', code: 'unauthorized' }, 401);
  // A write the global database did not answer in time after a connection had
  // taken it (db/breaker.ts): cancelled, but it may have been applied before the
  // cancel reached it. 500, not 503, as for an exec whose outcome is unknown
  // (api/sandboxes.ts isExecOutcomeUnknown): a 503 tells clients to send it
  // again, and that could apply it twice. Reported, grouped per episode
  // (dbErrors.infraFingerprint 'db-outcome-unknown').
  if (isDbOutcomeUnknownError(err)) {
    console.warn(`[server] ${c.req.method} ${path} database write outcome unknown (no answer within the deadline after it was sent) → 500 outcome_unknown`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbOutcomeUnknown: true });
    } catch { /* enrichment must never mask the original error */ }
    return c.json({
      error: 'the database did not answer in time after this change was sent; it may or may not have been applied, so read it back before sending it again',
      code: 'outcome_unknown',
    }, 500);
  }
  // Transient DB pooler drop — PlanetScale/PSBouncer reaps a pooled connection
  // the client still believed was live, so an in-flight query rejects with
  // `write CONNECTION_ENDED|CLOSED <host>:6432`. NOT a server bug: the next query
  // opens a fresh connection. Return a retryable 503 (host pollers + SDKs retry)
  // and log quietly, instead of a 500 "unhandled" that pages Sentry on every
  // idle-conn reap (was the top prod-error source on /internal/hosts/…/commands/poll).
  // CONNECT_TIMEOUT joined the list 2026-07-29: a PlanetScale pooler episode
  // (Jul 28 18:44–00:10) surfaced 7 unhandled 500s on the host poll route as
  // `write CONNECT_TIMEOUT eu-central-1.pg.psdb.cloud:6432` — same transient
  // class (fresh connection succeeds on retry), same correct answer: 503.
  // Bun's socket layer rejects a write on a connection the pooler already
  // closed with a bare 'Socket is closed' and no code: prod 2026-10-29 sent
  // these to hosts as 500 internal, which they do not retry. A socket reset
  // (`read ECONNRESET`, `write EPIPE`) is the same class: prod 2026-11-02 sent
  // GET /v1/volumes/:id and a host's meta-flushed to 500 on one. One list for
  // both, in dbErrors.isTransientDbConnectionError.
  if (isTransientDbConnectionError(err)) {
    console.warn(`[server] ${c.req.method} ${path} transient DB connection drop (${err?.code ?? m.slice(0, 48)}) → 503`);
    return dbUnavailable(c, 'database connection reset, retry', isPostgresClientFailure(err));
  }
  // Read-only database. Server-side Postgres error (SQLSTATE 25006), returned
  // when the connected node is a standby in recovery or has
  // `default_transaction_read_only = on`. The application cannot cause it and
  // cannot fix it by retrying THIS request, but it is transient infrastructure
  // state, not a code bug — so it belongs with the class above rather than in
  // the "unhandled 500 + page Sentry" bucket, where on 2026-07-27 it produced
  // 150+ identical generic exceptions that named neither the cause nor the fix.
  // Callers (host pollers, SDKs) already retry 503. Runbook: OPS.md, and
  // GET /health/deep reports the condition directly.
  //
  // SQLSTATE-first, and the message fallback is ANCHORED. An unanchored
  // substring match is a trap here: the phrase can appear inside an error the
  // application really did cause — a 22P02 echoing caller-supplied input, a
  // build log, a misconfigured env value — and silently downgrade a genuine
  // bug to "transient infra, retry", stripping the actionable message from both
  // the response and the log. Proven live during review with a bad
  // PT_ADMIN_ORG_ID whose name embedded the phrase.
  //
  // And it still reports. Skipping captureException here would blind the exact
  // class of incident #431 was FOUND by: that write-dead pooled connection
  // surfaced only because request-path errors reached Sentry as unhandled 500s.
  // /health/deep does not cover it either — the poison there was per-connection,
  // so a probe on one pooled connection reports writable. A 503 nobody sees is
  // worse than a 500 that pages. Report it, just don't dress it up as a 500.
  // One definition, shared with the background workers (see dbErrors.ts) so the
  // reconciler / seed-baker / leader / billing classify this identically.
  const readOnlyDb = isReadOnlyDbError(err);
  if (readOnlyDb) {
    console.warn(`[server] ${c.req.method} ${path} database is read-only (standby/recovery or default_transaction_read_only=on) → 503`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbReadOnly: true });
    } catch { /* enrichment must never mask the original error */ }
    return dbUnavailable(c, 'database is read-only, retry');
  }
  // The rest of the "the database could not serve this" classes: connection
  // exception (08), insufficient resources (53), operator intervention (57 —
  // including a statement_timeout cancel), system error (58). None of them can
  // be produced by a wrong credential, and before this they fell through to the
  // unhandled-500 bucket, where an API-key request arriving during a pool
  // stumble was indistinguishable from a bug in a handler. Reported, not
  // swallowed — the grouping key in dbErrors.ts keeps one episode to one alert.
  if (isDatabaseUnavailableError(err)) {
    console.warn(`[server] ${c.req.method} ${path} database unavailable (SQLSTATE ${err?.code}) → 503`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbUnavailable: err?.code });
    } catch { /* enrichment must never mask the original error */ }
    c.header('Retry-After', String(shedRetryAfterSeconds()));
    return dbUnavailable(c, 'database unavailable, retry');
  }
  // A deadlock (40P01) that outlived its retries (db/retry.ts withRetry): the
  // transaction rolled back whole and the same request can succeed, so the
  // caller retries it rather than reading a server bug. Still reported: a
  // deadlock that escapes is a lock order to fix.
  if (err?.code === '40P01') {
    console.warn(`[server] ${c.req.method} ${path} deadlock detected → 503`);
    try {
      const auth = c.get('auth') as AuthCtx | undefined;
      captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId, dbDeadlock: true });
    } catch { /* enrichment must never mask the original error */ }
    c.header('Retry-After', '1');
    return dbUnavailable(c, 'deadlock detected, retry');
  }
  console.error(`[server] ${c.req.method} ${path} unhandled:`, err?.stack || err);
  // Genuine 500 — the 4xx/auth/zod branches above already returned, so anything
  // reaching here is an actual server bug worth an alert.
  try {
    const auth = c.get('auth') as AuthCtx | undefined;
    captureException(err, { method: c.req.method, path, orgId: auth?.orgId, apiKeyId: auth?.apiKeyId });
  } catch { /* enrichment must never mask the original error */ }
  return c.json({ error: m.slice(0, 500), code: 'internal' }, 500);
}
