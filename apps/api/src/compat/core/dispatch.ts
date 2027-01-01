// In-process dispatch into the native sandboxes route.
//
// Rather than re-implement create/exec/expose (2.8k lines of warm-pool,
// scheduling, billing emit, expose), the compat layer TRANSLATES a vendor
// request into a Platinum `/v1/sandboxes` request and runs it through the real
// handler in-process — no TCP hop.
//
// The native handlers live under the `/v1/*` middleware stack (auth → audit →
// spend gate → scopes). Dispatching straight to `sandboxesRoute` would bypass
// the spend gate (402 when an org is over its limit) and the audit safety net.
// So this dispatcher re-composes the correctness-critical guards around the
// route: inject-auth → spend-gate → auditSafetyNet → sandboxesRoute. Auth is
// already resolved by the compat layer, so it is injected directly instead of
// re-parsed from a header.

import { Hono } from 'hono';
import { sandboxesRoute } from '../../api/sandboxes';
import { auditSafetyNet } from '../../audit';
import { isOverLimit } from '../../spendLimits';
import { isOrgTombstoned } from '../../orgTombstone';
import { isUserOverLimit } from '../../userSpendLimits';
import { spendReducingWrite } from '../../spendGatePolicy';
import { scopeAllows, suspiciousScopePath } from '../../scopes';
import { confinementRoots, inScope, sandboxIdFromPath } from '../../sandboxScope';
import type { AuthCtx } from './types';
import { apiOnError } from '../../apiOnError';

type Vars = { auth: AuthCtx };
/**
 * Reserved sandbox metadata an in-process service sets on a create it sends
 * here (the browsers service's `browser_id`, and `browser_profile_id` for a
 * browser started from a saved profile, or `residentialExitRaceUntil` for one
 * whose exit is being raced, browsers/exitRace.ts). The create strips the same
 * keys from the caller's metadata (sandboxes.ts stripReservedMetadata) and adds
 * these back (serviceMetadataOf). Only this dispatcher can put them in a
 * request's env: an HTTP request's env is the Bun server.
 */
/** `browserBillingHeld`: a starting browser's sandbox, not billed until its browser is handed out
 *  (billingHold.ts). `pool`: a browser made ahead for its org's warm pool (browsers/warmPool.ts). Its sandbox carries
 *  metadata.pool = true, the mark billing and the reconciler already read as platform inventory, until
 *  the create that claims it takes the mark off. */
export type ServiceMetadata = { browser_id: string; browser_profile_id?: string; residentialSession?: number; residentialExitRaceUntil?: number; pool?: true; browserBillingHeld?: true;
  /** A warm-pool fill keeping its bucket's floor off the preferred hosts (browsers/preferHosts.ts wantsFloorFill). */
  hostFloor?: true };
/**
 * A delete the expiry sweep sends (sandboxTtl.ts): admitted only while the
 * sandbox's expires_at is still this value (ISO text, full precision) and past.
 * Only this dispatcher can put it in a request's env, like ServiceMetadata.
 */
export type DeleteIfExpiresAt = string;
type Bindings = { __auth: AuthCtx; __serviceMetadata?: ServiceMetadata; __deleteIfExpiresAt?: DeleteIfExpiresAt };
type Env = { Bindings: Bindings; Variables: Vars };

const dispatcher = new Hono<Env>();

// The native route throws for a caller mistake (a zod .parse(), a bad JSON
// body) and relies on the request boundary to turn that into a 400. This app
// is called in-process, so the main app.onError never sees its errors: without
// the same mapping here, a Daytona/E2B caller got Hono's default 500 text for
// input native answers 400 to (giga C3: preview-url port 0 or 70000).
dispatcher.onError(apiOnError);

// 1) Inject the pre-resolved auth so downstream handlers/guards see it exactly
//    as authMiddleware would have set it.
dispatcher.use('*', async (c, next) => {
  c.set('auth', c.env.__auth);
  await next();
});

// 1b) Machine-credential confinement. The vendor-compat surface is reached
//     through its own hostname/prefix rather than the /v1 authMiddleware, so
//     the confinement check there does not cover it. No host-agent call ever
//     lands here, so a blanket deny is correct — and necessary, because the
//     scope guard immediately below bypasses on a non-array `scopes`.
dispatcher.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (auth?.role === 'host' || auth?.role === 'cache') {
    return c.json({ error: 'forbidden', code: 'machine_credential_confined' }, 403);
  }
  await next();
});

// Keep API-key scopes identical to /v1/sandboxes. Compatibility routes are a
// different wire surface, not a way around a read-only or resource-scoped key.
dispatcher.use('*', async (c, next) => {
  const auth = c.get('auth');
  if (!auth || auth.role === 'admin' || !Array.isArray(auth.scopes) || auth.scopes.includes('*')) return next();
  const action = c.req.method === 'GET' || c.req.method === 'HEAD' ? 'read' : 'write';
  if (scopeAllows(auth.scopes, 'sandboxes', action)) return next();
  return c.json({
    error: `this API key is not authorized for sandboxes:${action}`,
    code: 'insufficient_scope',
    required: `sandboxes:${action}`,
  }, 403);
});

// 1c) Object-level confinement for `sandbox:<id>` keys — the SECOND of the two
//     gates (scopes.ts). The guard above only answers "may this key touch the
//     sandboxes route group", which a `sandbox:<id>` key always may; on /v1 the
//     scope middleware (server.ts) then confines it to its own sandbox and that
//     sandbox's children by row. This plane is mounted outside /v1, so without
//     the same check here a key handed to code inside sandbox A could exec,
//     read and write files, and drive the lifecycle of every other sandbox in
//     its org (security review H1; reproduced on Dev 2026-10-22: Daytona
//     /toolbox/<B>/process/execute answered 200 to a key whose native
//     /v1/sandboxes/<B>/exec is 403).
//
//     Graded on the request URL — i.e. AFTER dot segments are resolved — so a
//     path composed from a guest-reported value is judged on the sandbox it
//     actually reaches, not the one it started from. Collection routes (list,
//     create) carry no id and are confined inside sandboxes.ts, as on /v1.
//     Same refusal, same codes, same order as the native middleware.
dispatcher.use('*', async (c, next) => {
  const roots = confinementRoots(c.get('auth'));
  if (!roots.length) return next();
  // Re-rooted so the native parsers read it exactly as they read a /v1 path.
  const path = '/v1/sandboxes' + new URL(c.req.url).pathname;
  if (suspiciousScopePath(path)) {
    return c.json({ error: 'request path must not contain percent-encoding or dot segments', code: 'bad_request' }, 400);
  }
  const target = sandboxIdFromPath(path);
  if (target && !(await inScope(target, roots))) {
    return c.json({
      error: `this API key is scoped to sandbox ${roots.join(', ')} and its children`,
      code: 'sandbox_out_of_scope',
    }, 403);
  }
  return next();
});

// 2) Soft-delete + spend-limit gate — mirrors server.ts. Spend-INCREASING
//    methods (POST/PUT/PATCH) are refused when the org is deleted, or when the
//    org (or acting user) is over its hard limit; GET/HEAD/DELETE stay open.
//    Admins exempt. Fail-open on unknown org.
//
//    The tombstone half MUST be here and not only in the /v1 middleware: this
//    plane is mounted outside /v1 (server.ts registers /api/e2b, /api/daytona,
//    /sandbox), so the native gate never runs for it. Without this, a
//    soft-deleted org could still drive its sandboxes through the vendor
//    surface — setting auto-stop, exec'ing, writing files — while the identical
//    native call returned 410. Only the handful of handlers carrying their own
//    inline creditGate check were covered; everything else was open.
dispatcher.use('*', async (c, next) => {
  const method = c.req.method;
  if (method === 'GET' || method === 'HEAD' || method === 'DELETE') return next();
  const auth = c.get('auth');
  if (!auth || auth.role === 'admin') return next();
  if (await isOrgTombstoned(auth.orgId)) {
    return c.json({ error: 'this organization has been deleted', code: 'organization_deleted' }, 410);
  }
  // Same cost-reducing allowlist as the native gate. Paths here are relative
  // to the sandboxes route, so they are re-rooted before matching.
  if (spendReducingWrite(method, '/v1/sandboxes' + c.req.path)) return next();
  if (isOverLimit(auth.orgId)) {
    return c.json({ error: 'usage limit reached', code: 'usage_limit_exceeded' }, 402);
  }
  if (auth.userId && isUserOverLimit(auth.orgId, auth.userId)) {
    return c.json({ error: 'user spend cap reached', code: 'user_usage_limit_exceeded' }, 402);
  }
  return next();
});

// 3) Audit safety net — any mutating request that finishes without an explicit
//    audit() row gets an `unaudited_mutation` backstop, same as native /v1/*.
dispatcher.use('*', auditSafetyNet);

// 4) The real route. Mounted at '/', so native `.post('/')` = create,
//    `.get('/:id')` = get, `.post('/:id/exec')` = exec, etc.
dispatcher.route('/', sandboxesRoute);

interface InternalResponse<T = unknown> { status: number; body: T; }

// Dispatch a Platinum sandboxes-route call with a pre-resolved auth context.
// `path` is relative to the sandboxes route root (e.g. '/', '/sbx_x',
// '/sbx_x/exec'). Returns the parsed JSON body + status.
export async function internalRequest<T = unknown>(
  auth: AuthCtx,
  method: string,
  path: string,
  body?: unknown,
  query?: Record<string, string | number | undefined>,
  service?: ServiceMetadata,
  extra?: { deleteIfExpiresAt?: DeleteIfExpiresAt; headers?: Record<string, string> },
): Promise<InternalResponse<T>> {
  const qs = query
    ? '?' + Object.entries(query)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&')
    : '';
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { 'content-type': 'application/json' };
  }
  if (extra?.headers) init.headers = { ...(init.headers as Record<string, string> ?? {}), ...extra.headers };
  const res = await dispatcher.request(path + qs, init, {
    __auth: auth,
    ...(service ? { __serviceMetadata: service } : {}),
    ...(extra?.deleteIfExpiresAt ? { __deleteIfExpiresAt: extra.deleteIfExpiresAt } : {}),
  });
  const text = await res.text();
  let parsed: unknown = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed as T };
}

// Raw variant for the file endpoints, which take/return bytes (not JSON).
// `body` is sent verbatim; the response is returned as bytes + status so the
// caller decides how to decode.
export async function internalRequestRaw(
  auth: AuthCtx,
  method: string,
  path: string,
  opts?: { body?: Uint8Array | string; contentType?: string; query?: Record<string, string | number | undefined> },
): Promise<{ status: number; bytes: Uint8Array; contentType: string }> {
  const qs = opts?.query
    ? '?' + Object.entries(opts.query)
        .filter(([, v]) => v !== undefined && v !== '')
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
        .join('&')
    : '';
  const init: RequestInit = { method };
  if (opts?.body !== undefined) {
    init.body = opts.body;
    init.headers = { 'content-type': opts.contentType ?? 'application/octet-stream' };
  }
  const res = await dispatcher.request(path + qs, init, { __auth: auth });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, bytes, contentType: res.headers.get('content-type') ?? 'application/octet-stream' };
}
