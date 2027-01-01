// Regression test for the HOST:* self-service super-admin escalation.
//
// POST /v1/auth/api-keys must refuse to mint privileged host scopes for any
// non-(bare-ADMIN_TOKEN) caller. The bug: the 403 guard compared the RAW
// requested scopes case-sensitively, but normalizeScopes() lowercases + trims
// before storing — so "HOST:*" slipped past the guard and was stored as the
// canonical "host:*", which authenticate() promotes to role='admin' (cluster
// super-admin). Fix: normalize FIRST, then gate on the canonical scopes.
//
// Harness: mount the real authRoute over a stubbed DB + audit (no Postgres),
// exactly like profile.test.ts. We assert on HTTP status AND on whether a key
// row was ever inserted (defense-in-depth: a 200 that stored host:* is the bug).

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

// ── programmable DB stub — capture inserted api_key rows ─────────────────────
let inserted: any[] = [];
const selectChain: any = {
  from() { return this; }, where() { return this; }, orderBy() { return this; },
  limit() { return Promise.resolve([]); },
};
mock.module('../db/client', () => {
  const db = {
    select: () => selectChain,
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: (v: any) => { inserted.push(v); const p: any = Promise.resolve(undefined); p.onConflictDoUpdate = async () => undefined; return p; } }),
    delete: () => ({ where: async () => undefined }),
    execute: async () => [],
    // The mint counts live keys and inserts in one transaction (per-org cap).
    transaction: async (fn: (tx: any) => any) => fn(db),
  };
  return { db, sql: {}, url: '' };
});
// audit is not under test — stub it so the mint path is hermetic.
mock.module('../audit', () => ({
  deleteAuditTail: () => ({ token: 'delete-audit-test', query: {} as any, finish: async () => {} }), audit: async () => {}, auditRaw: async () => {}, ctxActor: () => ({}) }));

const { authRoute } = await import('./auth');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err), code: 'internal' }, 500));
app.route('/', authRoute);

// A normal org MEMBER holding a default *-scoped pt_live_ key: role 'org',
// carries an apiKeyId (so isBareSuperAdmin is false).
const MEMBER = { orgId: 'org_1', userId: 'usr_1', role: 'org', orgRole: 'member', apiKeyId: 'key_self' };

async function mint(scopes: string[], auth: any = MEMBER) {
  currentAuth = auth;
  const res = await app.request('/api-keys', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'k', scopes }),
  });
  return { res, json: (await res.json().catch(() => null)) as any };
}

beforeEach(() => { inserted = []; });

// ── the escalation: every case/whitespace variant of a host scope is refused ──
const HOST_VARIANTS = ['host:*', 'HOST:*', 'Host', 'HOST', ' host:*', 'host', ' HOST ', 'hOsT:*', 'HoSt:*'];
for (const variant of HOST_VARIANTS) {
  test(`member cannot mint host-scope variant ${JSON.stringify(variant)} → 403, nothing stored`, async () => {
    const { res, json } = await mint([variant]);
    expect(res.status).toBe(403);
    expect(json?.code).toBe('scope_forbidden');
    expect(inserted.length).toBe(0);
  });
}

// A host scope hidden among ordinary scopes must still be caught.
test('member cannot smuggle HOST:* alongside a normal scope → 403', async () => {
  const { res } = await mint(['sandboxes:read', 'HOST:*']);
  expect(res.status).toBe(403);
  expect(inserted.length).toBe(0);
});

// ── controls: ordinary scopes still work; bare super-admin still may mint host ──
test('member CAN mint an ordinary scope → 200, stored, never a host scope', async () => {
  const { res, json } = await mint(['sandboxes:write']);
  expect(res.status).toBe(200);
  expect(inserted.length).toBe(1);
  expect(inserted[0].scopes).toEqual(['sandboxes:write']);
  expect(inserted[0].scopes.some((s: string) => s === 'host' || s === 'host:*')).toBe(false);
});

test('bare ADMIN_TOKEN super-admin (no session, no apiKey) CAN still mint host:*', async () => {
  const { res, json } = await mint(['HOST:*'], { orgId: 'org_admin', role: 'admin' });
  expect(res.status).toBe(200);
  // stored canonicalized to host:* (the legitimate host-key path)
  expect(inserted[0].scopes).toContain('host:*');
});
