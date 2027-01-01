// Unit tests for the central audit writer + safety net. DB-free: everything
// asserts against the in-process buffer via _test.drain() — nothing flushes
// (buffered rows only hit Postgres via the 2s timer / 100-row threshold /
// explicit flushAudit(), none of which fire inside these tests).

import { describe, test, expect, afterEach } from 'bun:test';
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { audit, auditRaw, auditSafetyNet, actorTypeOf, sourceOf, sanitizeMeta, AUDIT_META_MAX_BYTES, _test } from './audit';
import { canReadAudit } from './api/audit';
import type { AuthCtx } from './auth';

const org = (over: Partial<AuthCtx> = {}): AuthCtx =>
  ({ orgId: 'org_1', apiKeyId: null, role: 'org', ...over }) as AuthCtx;

afterEach(() => { _test.drain(); _test.stop(); });

describe('actorTypeOf', () => {
  test('session user → user', () => {
    expect(actorTypeOf(org({ userId: 'u1', sessionId: 's1' }))).toBe('user');
  });
  test('api key → api_key', () => {
    expect(actorTypeOf(org({ apiKeyId: 'key_1' }))).toBe('api_key');
  });
  test('host-bound key → system', () => {
    expect(actorTypeOf(org({ apiKeyId: 'key_1', hostId: 'h1', role: 'admin' }))).toBe('system');
  });
  test('bootstrap token → system', () => {
    expect(actorTypeOf(org({ apiKeyId: 'bootstrap:tok1', role: 'admin' }))).toBe('system');
  });
  test('bare ADMIN_TOKEN → admin_token', () => {
    expect(actorTypeOf(org({ role: 'admin' }))).toBe('admin_token');
  });
});

describe('sourceOf', () => {
  const ua = (s?: string) => new Headers(s ? { 'user-agent': s } : {});
  test('session → web (UA ignored)', () => {
    expect(sourceOf(org({ userId: 'u1', sessionId: 's1' }), ua('pt-cli/1.0'))).toBe('web');
  });
  test('pt-cli/ and pt/ → cli', () => {
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('pt-cli/0.3.1'))).toBe('cli');
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('pt/0.3.1'))).toBe('cli');
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('platinum-cli/9'))).toBe('cli');
  });
  test('platinum-sdk / -python / -ts → sdk', () => {
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('platinum-sdk/2'))).toBe('sdk');
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('platinum-python/2'))).toBe('sdk');
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('platinum-ts/2'))).toBe('sdk');
  });
  test('pt-mcp/ → mcp (was previously misclassified as null)', () => {
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('pt-mcp/0.2.0'))).toBe('mcp');
  });
  test('the cli regex does NOT swallow pt-mcp/', () => {
    // Regression guard: the fix depends on cli matching `pt/` or `pt-cli/` only.
    expect(/\bpt(-cli)?\/|platinum-cli/.test('pt-mcp/0.2.0')).toBe(false);
  });
  test('unknown / empty UA → null', () => {
    expect(sourceOf(org({ apiKeyId: 'k' }), ua('curl/8.0'))).toBeNull();
    expect(sourceOf(org({ apiKeyId: 'k' }), ua())).toBeNull();
  });
});

describe('canReadAudit', () => {
  test('org owner and admin pass', () => {
    expect(canReadAudit(org({ orgRole: 'owner' }))).toBe(true);
    expect(canReadAudit(org({ orgRole: 'admin' }))).toBe(true);
  });
  test('plain member denied', () => {
    expect(canReadAudit(org({ orgRole: 'member' }))).toBe(false);
  });
  test('userless api key (no orgRole) denied', () => {
    expect(canReadAudit(org({ apiKeyId: 'key_1' }))).toBe(false);
  });
  test('platform super-admin passes without orgRole', () => {
    expect(canReadAudit(org({ role: 'admin' }))).toBe(true);
  });
});

describe('audit()', () => {
  test('buffered write stamps actor, status, impersonation and marks audited', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      (c as any).set('auth', org({ userId: 'u1', sessionId: 's1', impersonatedBy: 'admin_9' }));
      await next();
    });
    app.post('/thing', async (c) => {
      await audit(c, 'thing.create', { resourceType: 'thing', resourceId: 't1' });
      return c.json({ ok: true });
    });
    const res = await app.request('/thing', { method: 'POST' });
    expect(res.status).toBe(200);
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].action).toBe('thing.create');
    expect(rows[0].actorUserId).toBe('u1');
    expect(rows[0].actorType).toBe('user');
    expect(rows[0].status).toBe('ok');
    expect(rows[0].source).toBe('web');
    expect((rows[0].metadata as any).impersonated_by).toBe('admin_9');
    expect(rows[0].id).toStartWith('aud_');
  });

  test('auditRaw enqueues context-free rows', async () => {
    await auditRaw({ orgId: null, action: 'config.set', actorType: 'admin_token', status: 'ok' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].orgId).toBeNull();
    expect(rows[0].actorType).toBe('admin_token');
  });
});

describe('auditSafetyNet', () => {
  const makeApp = (auth: AuthCtx | null) => {
    const app = new Hono();
    if (auth) app.use('*', async (c, next) => { (c as any).set('auth', auth); await next(); });
    app.use('*', auditSafetyNet);
    return app;
  };

  test('fires on an unaudited 2xx mutation', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    app.post('/v1/widgets', (c) => c.json({ ok: true }));
    await app.request('/v1/widgets', { method: 'POST' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].action).toBe('unaudited_mutation');
    expect(rows[0].status).toBe('ok');
    expect(rows[0].resourceId).toBe('POST /v1/widgets');
  });

  // A REFUSAL IS NOT AN UNAUDITED MUTATION.
  //
  // Prod, 24 h to 2026-09-23: 1,846 rows under this action, of which 1,012 were
  // 429 and 785 were 409 — 97.3% turned-away requests that changed nothing. The
  // action's own name was wrong for every one of them, and the thing the net is
  // FOR (a handler that writes and forgets to audit) would have been one row in
  // a thousand. The NET_SKIP comment records the previous round of the same
  // defect at "~88% of the audit log", crushing retention to ~90 minutes.
  test('a 429 is not recorded — the limiter answered, no handler ran', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    app.post('/v1/widgets', (c) => c.json({ error: 'slow down' }, 429));
    await app.request('/v1/widgets', { method: 'POST' });
    expect(_test.drain().length).toBe(0);
  });

  test('a 409 is not recorded — the handler refused before writing', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    app.post('/v1/sandboxes/sbx_1/archive', (c) => c.json({ error: 'already archiving' }, 409));
    await app.request('/v1/sandboxes/sbx_1/archive', { method: 'POST' });
    expect(_test.drain().length).toBe(0);
  });

  test('but an AUTHORIZATION refusal still is — 401/402/403 are security signal', () => {
    // The docstring promises the spend gate's 402s land here as 'denied'. A
    // blanket "skip every 4xx" would have taken those with it.
    const src = readFileSync(join(import.meta.dir, 'audit.ts'), 'utf8');
    const net = src.slice(src.indexOf('export async function auditSafetyNet'));
    const body = net.slice(0, net.indexOf('\n}\n') + 3);
    expect(body).toContain('status === 409 || status === 429');
    expect(body).not.toMatch(/status\s*>=\s*400\s*\)\s*return/);
  });

  test('records 402/403 as denied', async () => {
    const app = makeApp(org());
    app.post('/v1/spendy', (c) => c.json({ error: 'limit' }, 402));
    await app.request('/v1/spendy', { method: 'POST' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe('denied');
  });

  test('silent when the handler audited', async () => {
    const app = makeApp(org({ userId: 'u1', sessionId: 's1' }));
    app.post('/v1/thing', async (c) => {
      await audit(c, 'thing.create', { resourceId: 't1' });
      return c.json({ ok: true });
    });
    await app.request('/v1/thing', { method: 'POST' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);          // only the real event
    expect(rows[0].action).toBe('thing.create');
  });

  test('skips GET, redirects, route-miss 404s, and unauthenticated requests', async () => {
    const authed = makeApp(org());
    // Mirror server.ts: real route-miss 404s are flagged route_miss and skipped.
    authed.notFound((c) => { (c as any).set('route_miss', true); return c.json({ e: 'nf' }, 404); });
    authed.get('/v1/list', (c) => c.json([]));
    authed.post('/v1/alias', (c) => c.redirect('/v1/auth/alias', 308));
    await authed.request('/v1/list');
    await authed.request('/v1/alias', { method: 'POST' });
    await authed.request('/v1/nope', { method: 'POST' });   // route-miss 404
    const anon = makeApp(null);
    anon.post('/v1/public', (c) => c.json({ ok: true }));
    await anon.request('/v1/public', { method: 'POST' });
    expect(_test.drain().length).toBe(0);
  });

  test('captures a matched-handler 404 (cross-tenant probe) but not the file-op flood', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    // A matched handler returning 404 (e.g. org-scoped "not your sandbox") is a
    // real outcome — route_miss is NOT set, so the net records it.
    app.delete('/v1/sandboxes/sbx_other', (c) => c.json({ e: 'not found' }, 404));
    // Hot data-plane file op — must be skipped even though unaudited.
    app.put('/v1/sandboxes/sbx_1/files', (c) => c.json({ ok: true }));
    // Its sibling on the same boundary: the atomic replace is the same
    // data-plane write under a deeper path, and NET_SKIP's `files\b` has to
    // keep covering it — the audit-coverage exemption is written on that.
    app.put('/v1/sandboxes/sbx_1/files/atomic', (c) => c.json({ ok: true }));
    await app.request('/v1/sandboxes/sbx_other', { method: 'DELETE' });
    await app.request('/v1/sandboxes/sbx_1/files', { method: 'PUT' });
    await app.request('/v1/sandboxes/sbx_1/files/atomic', { method: 'PUT' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].resourceId).toBe('DELETE /v1/sandboxes/sbx_other');
    expect(rows[0].status).toBe('error');
  });

  test('skips idempotent lifecycle/expose no-ops but still nets a real unaudited mutation', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    // High-frequency idempotent verbs — real changes audit themselves; the net
    // must NOT emit unaudited_mutation for their no-op re-calls.
    app.post('/v1/sandboxes/sbx_1/expose', (c) => c.json({ ok: true }));
    app.post('/v1/sandboxes/sbx_1/start',  (c) => c.json({ ok: true }));
    app.post('/v1/sandboxes/sbx_1/stop',   (c) => c.json({ ok: true }));
    app.post('/v1/sandboxes/sbx_1/pause',  (c) => c.json({ ok: true }));
    app.post('/v1/sandboxes/sbx_1/resume', (c) => c.json({ ok: true }));
    app.delete('/v1/sandboxes/sbx_1/expose/8080', (c) => c.json({ ok: true }));
    // A genuinely unaudited endpoint still gets caught.
    app.post('/v1/sandboxes/sbx_1/resize', (c) => c.json({ ok: true }));
    for (const p of ['expose', 'start', 'stop', 'pause', 'resume']) {
      await app.request(`/v1/sandboxes/sbx_1/${p}`, { method: 'POST' });
    }
    await app.request('/v1/sandboxes/sbx_1/expose/8080', { method: 'DELETE' });
    await app.request('/v1/sandboxes/sbx_1/resize', { method: 'POST' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect(rows[0].resourceId).toBe('POST /v1/sandboxes/sbx_1/resize');
  });

  test('successful read-only relay verification is not a mutation; denials and other verbs remain audited', async () => {
    const app = makeApp(org({ apiKeyId: 'key_1' }));
    const path = '/v1/sandboxes/sbx_1/kortix-relay/verify';
    app.post(path, (c) => c.body(null, c.req.header('x-deny') ? 403 : 200));
    app.delete(path, (c) => c.body(null, 200));
    await app.request(path, { method: 'POST' });
    expect(_test.drain()).toEqual([]);
    await app.request(path, { method: 'POST', headers: { 'x-deny': '1' } });
    expect(_test.drain().map(r => r.status)).toEqual(['denied']);
    await app.request(path, { method: 'DELETE' });
    expect(_test.drain()).toHaveLength(1);
  });

  test('stamps impersonated_by on safety-net rows', async () => {
    const app = makeApp(org({ userId: 'u1', sessionId: 's1', impersonatedBy: 'admin_9' }));
    app.post('/v1/thing', (c) => c.json({ ok: true }));
    await app.request('/v1/thing', { method: 'POST' });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    expect((rows[0].metadata as any).impersonated_by).toBe('admin_9');
  });
});

describe('metadata size cap', () => {
  test('metadata at or under 16 KiB is stored as given (NUL still stripped)', () => {
    expect(AUDIT_META_MAX_BYTES).toBe(16 * 1024);
    const m = { set: ['A', 'B'], n: 3, nested: { s: 'x\0y' } };
    expect(sanitizeMeta(m)).toEqual({ set: ['A', 'B'], n: 3, nested: { s: 'xy' } });
    // Exactly at the cap passes untouched.
    const base = JSON.stringify({ v: '' }).length;
    const atCap = { v: 'a'.repeat(AUDIT_META_MAX_BYTES - base) };
    expect(Buffer.byteLength(JSON.stringify(atCap))).toBe(AUDIT_META_MAX_BYTES);
    expect(sanitizeMeta(atCap)).toEqual(atCap);
  });

  test('over 16 KiB becomes {truncated, bytes, keys} with the first 20 top-level keys', () => {
    const m: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) m[`k${i}`] = 'v'.repeat(1000);
    const bytes = Buffer.byteLength(JSON.stringify(m), 'utf8');
    expect(bytes).toBeGreaterThan(AUDIT_META_MAX_BYTES);
    expect(sanitizeMeta(m)).toEqual({ truncated: true, bytes, keys: Array.from({ length: 20 }, (_, i) => `k${i}`) });
  });

  test('the cap counts UTF-8 bytes, not characters', () => {
    const m = { v: 'é'.repeat(9000) };                // 9,008 chars, 18,008 bytes
    expect(JSON.stringify(m).length).toBeLessThan(AUDIT_META_MAX_BYTES);
    const out = sanitizeMeta(m);
    expect(out.truncated).toBe(true);
    expect(out.bytes).toBe(Buffer.byteLength(JSON.stringify(m), 'utf8'));
  });

  test('a giant key is trimmed in the summary, and the impersonation stamp survives', () => {
    const big = 'K'.repeat(20_000);
    const out = sanitizeMeta({ [big]: 1, impersonated_by: 'admin_9' });
    expect(out.truncated).toBe(true);
    expect((out.keys as string[])[0]).toBe('K'.repeat(128));
    expect(out.impersonated_by).toBe('admin_9');
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThan(1024);
  });

  test('buffered rows carry the summary, never the oversized payload', async () => {
    await auditRaw({ orgId: 'org_1', action: 'thing.big', metadata: { keys: Array.from({ length: 5000 }, (_, i) => `KEY_${i}`) } });
    const rows = _test.drain();
    expect(rows.length).toBe(1);
    const meta = rows[0].metadata as any;
    expect(meta.truncated).toBe(true);
    expect(meta.keys).toEqual(['keys']);
    expect(meta.bytes).toBeGreaterThan(AUDIT_META_MAX_BYTES);
  });
});
