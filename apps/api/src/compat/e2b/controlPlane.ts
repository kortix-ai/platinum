// e2b control plane — served on `api.<PT_E2B_DOMAIN>`.
//
// Invoked from the Bun.serve fetch handler (host-based routing). A user sets
//   E2B_API_KEY=pt_live_…   E2B_DOMAIN=e2b.<host>
// and the UNMODIFIED e2b SDK's control calls land here. Per-sandbox filesystem/
// process/pty traffic goes to the envd host instead (see envd.ts, P2/P3).

import { getOrgSuspension } from '../../orgSuspension';
import { unfencedCompatCreateRefused } from '../../fencedNativeCreate';
import { Hono } from 'hono';
import { authenticateCompat } from '../core/auth';
import { isOrgTombstoned } from '../../orgTombstone';
import { AuthOverloadedError } from '../../authSemaphore';
import { CompatError } from '../core/sandboxService';
import * as svc from '../core/sandboxService';
import { e2bDomainConfigured } from './host';
import { envdTokenSecretConfigured } from './accessToken';
import { toE2bCreateResponse, toE2bSandbox, toNeutralCreate } from './map';
import type { AuthCtx } from '../core/types';
import { decodeCursor, encodeCursor, pageSize, paginationFingerprint } from '../core/pagination';

type Vars = { auth: AuthCtx };

function e2bError(status: number, message: string) { return { code: status, message }; }

// Turn a thrown CompatError (or anything) into an e2b error envelope.
function fail(c: any, e: unknown) {
  if (e instanceof CompatError) return c.json(e2bError(e.status, e.message), e.status as any);
  const msg = e instanceof Error ? e.message : String(e);
  return c.json(e2bError(500, msg), 500);
}

export const e2bControlPlane = new Hono<{ Variables: Vars }>();

// This app is ALSO fetched directly from the Bun.serve handler (the e2b API
// host short-circuits before the main Hono app), so the main app.onError never
// sees its errors. Map an auth-concurrency shed to a retryable 503 here; an
// overloaded CP is not an invalid API key.
e2bControlPlane.onError((err: any, c: any) => {
  if (err instanceof AuthOverloadedError || err?.name === 'AuthOverloadedError') {
    c.header('Retry-After', '1');
    return c.json(e2bError(503, 'overloaded, retry'), 503);
  }
  return fail(c, err);
});

// Soft-delete gate on the app itself. The canonical vendor host dispatches
// e2bControlPlane.fetch() straight from the Bun fetch handler, so a middleware
// registered on the /api/e2b mount in server.ts never runs for it.
e2bControlPlane.use('*', async (c, next) => {
  const m = c.req.method;
  if (m === 'GET' || m === 'HEAD') return next();
  const auth = await authenticateCompat(c.req.raw, 'e2b');
  if (auth && auth.role !== 'admin' && await isOrgTombstoned(auth.orgId)) {
    return c.json({ code: 410, message: 'this organization has been deleted' }, 410);
  }
  // Suspension too, as server.ts compatTombstoneGate applies on the /api/e2b
  // mount: the vendor host never passed through that gate, so a suspended org
  // still drove its sandboxes (network, timeouts, creates) through it.
  if (auth && auth.role !== 'admin') {
    const susp = await getOrgSuspension(auth.orgId);
    if (susp) return c.json({ code: 403, message: `this organization is suspended: ${susp.reason}` }, 403);
  }
  return next();
});

e2bControlPlane.use('*', async (c, next) => {
  const auth = await authenticateCompat(c.req.raw, 'e2b');
  if (!auth) return c.json(e2bError(401, 'Invalid API key'), 401);
  c.set('auth', auth);
  await next();
});

// A deployment without PT_COMPAT_TOKEN_SECRET cannot mint the envd access token
// every create and connect response carries. Answer that BEFORE doing anything:
// a create that boots the sandbox and then fails on the token leaves a running,
// billed box the caller never learns the id of (giga C1: one Dev run left 10).
function notConfigured(c: any) {
  return c.json({
    ...e2bError(503, 'e2b compatibility is not configured on this deployment (no envd token secret); nothing was created'),
    reason: 'e2b_compat_not_configured',
  }, 503);
}

// Create — blocks until running (e2b's Sandbox.create() returns a ready sandbox).
// Current SDKs post to /v2/sandboxes (Python e2b >= 2.x), older ones to
// /sandboxes; the body is the same NewSandbox shape on both.
const createHandler = async (c: any) => {
  if (!envdTokenSecretConfigured()) return notConfigured(c);
  const auth = c.get('auth');
  let created: Awaited<ReturnType<typeof svc.createSandbox>> | undefined;
  try {
    if (await unfencedCompatCreateRefused(auth, c.req.header('idempotency-key'))) {
      throw new CompatError(409, 'keyed compatibility creates are unavailable during the regional create canary', 'regional_create_unsupported');
    }
    const body = await c.req.json().catch(() => ({}));
    created = await svc.createSandbox(auth, toNeutralCreate(body));
    // e2b's Sandbox.create() hands back a sandbox the caller uses at once, and every
    // non-running state maps to "paused" (map.ts). A create whose native wait ran out
    // before running is a retryable refusal, never a ready-looking 201; the catch below
    // destroys the box, so nothing the caller cannot name outlives the request.
    if (created.state !== 'running') {
      throw new CompatError(503, `the sandbox was not ready before the create's wait ran out (state ${created.state}); nothing was kept — retry`, 'sandbox_not_ready');
    }
    return c.json(toE2bCreateResponse(created, e2bDomainConfigured(), auth), 201);
  } catch (e) {
    // The caller gets an error and no id, so nothing it owns may outlive this
    // request: destroy what was made before answering.
    if (created) await svc.deleteSandbox(auth, created.id).catch(() => {});
    if (e instanceof CompatError && e.code === 'sandbox_not_ready') c.header('Retry-After', '5');
    return fail(c, e);
  }
};
e2bControlPlane.post('/sandboxes', createHandler);
e2bControlPlane.post('/v2/sandboxes', createHandler);

// List — e2b uses GET /v2/sandboxes (running by default). We serve both /v1 and
// /v2 paths for SDK-version tolerance.
const listHandler = async (c: any) => {
  try {
    const filters = { state: c.req.query('state') ?? '', metadata: c.req.query('metadata') ?? '' };
    const fingerprint = paginationFingerprint(filters);
    const offset = decodeCursor(c.req.query('nextToken'), fingerprint);
    const limit = pageSize(c.req.query('limit'), 100, 100);
    let sandboxes = await svc.listSandboxes(c.get('auth'));
    if (filters.state === 'running') sandboxes = sandboxes.filter((s) => s.state === 'running');
    if (filters.state === 'paused') sandboxes = sandboxes.filter((s) => s.state === 'stopped' || s.state === 'archived');
    if (filters.metadata) {
      const wanted = Object.fromEntries(new URLSearchParams(filters.metadata));
      sandboxes = sandboxes.filter((s) => Object.entries(wanted).every(([k, v]) => s.metadata[k] === v));
    }
    const items = sandboxes.slice(offset, offset + limit);
    const next = offset + items.length < sandboxes.length
      ? encodeCursor({ offset: offset + items.length, fingerprint })
      : undefined;
    if (next) c.header('x-next-token', next);
    return c.json(items.map(toE2bSandbox));
  } catch (e) { return fail(c, e); }
};
e2bControlPlane.get('/sandboxes', listHandler);
e2bControlPlane.get('/v2/sandboxes', listHandler);

// getInfo
e2bControlPlane.get('/sandboxes/:id', async (c) => {
  try {
    const sbx = await svc.getSandbox(c.get('auth'), c.req.param('id'));
    return c.json(toE2bSandbox(sbx));
  } catch (e) { return fail(c, e); }
});

// connect — Sandbox.connect(id) is the SDK's documented way back to a PAUSED
// sandbox, so a paused one is resumed here (201), a running one only gets fresh
// credentials (200). `timeout` (seconds) resets the idle stop, as on create.
// Python e2b posts to /v2/sandboxes/:id/connect, TS e2b 2.x to the v1 path.
const PAUSED: ReadonlySet<string> = new Set(['stopping', 'stopped', 'archived']);
const connectHandler = async (c: any) => {
  if (!envdTokenSecretConfigured()) return notConfigured(c);
  try {
    const auth = c.get('auth');
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    let sbx = await svc.getSandbox(auth, id);
    const resumed = PAUSED.has(sbx.state);
    if (resumed) sbx = await svc.resumeSandbox(auth, id, { waitForRunning: true });
    if (typeof body?.timeout === 'number' && body.timeout > 0) {
      await svc.setLifecycleTimers(auth, id, { autoStopMinutes: Math.max(1, Math.ceil(body.timeout / 60)) });
    }
    return c.json(toE2bCreateResponse(sbx, e2bDomainConfigured(), auth), resumed ? 201 : 200);
  } catch (e) { return fail(c, e); }
};
e2bControlPlane.post('/sandboxes/:id/connect', connectHandler);
e2bControlPlane.post('/v2/sandboxes/:id/connect', connectHandler);

// kill
e2bControlPlane.delete('/sandboxes/:id', async (c) => {
  try {
    await svc.deleteSandbox(c.get('auth'), c.req.param('id'));
    return c.body(null, 204);
  } catch (e) { return fail(c, e); }
});

// setTimeout — e2b sends { timeout } in seconds → auto_stop_minutes.
e2bControlPlane.post('/sandboxes/:id/timeout', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const sec = typeof body?.timeout === 'number' ? body.timeout : 0;
    await svc.setLifecycleTimers(c.get('auth'), c.req.param('id'), {
      autoStopMinutes: Math.max(1, Math.ceil(sec / 60)),
    });
    return c.body(null, 204);
  } catch (e) { return fail(c, e); }
});

// pause / resume (connect)
e2bControlPlane.post('/sandboxes/:id/pause', async (c) => {
  try { await svc.pauseSandbox(c.get('auth'), c.req.param('id')); return c.body(null, 204); }
  catch (e) { return fail(c, e); }
});
e2bControlPlane.post('/sandboxes/:id/resume', async (c) => {
  try {
    const sbx = await svc.resumeSandbox(c.get('auth'), c.req.param('id'), { waitForRunning: true });
    return c.json(toE2bSandbox(sbx));
  } catch (e) { return fail(c, e); }
});

// network — e2b's updateNetwork(). REPLACE semantics: the body is the complete
// new policy and `{}` clears every rule, same as the native surface. The SDKs
// resolve their selector callbacks client-side, so the body is already plain
// JSON in the shape Platinum validates.
e2bControlPlane.post('/sandboxes/:id/network', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    return c.json(await svc.updateNetwork(c.get('auth'), c.req.param('id'), body) as any);
  } catch (e) { return fail(c, e); }
});
e2bControlPlane.get('/sandboxes/:id/network', async (c) => {
  try { return c.json(await svc.getNetwork(c.get('auth'), c.req.param('id')) as any); }
  catch (e) { return fail(c, e); }
});

// Anything else in the control-plane surface not yet mapped.
e2bControlPlane.all('*', (c) =>
  c.json(e2bError(501, `e2b-compat: ${c.req.method} ${c.req.path} not implemented yet`), 501),
);
