// Authorization tests for the billing router (2026-06 access-control pass).
//
// Rule under test: VIEWING billing is open to any org member, but MONEY/POLICY
// mutations — POST /checkout, POST /auto-topup, PUT /limits — are owner/admin
// (or platform super-admin) only. Implemented via canManageBilling() in
// billing.ts. We mount the real billingRoute over stubbed deps and inject an
// `auth` context per role, asserting the 403/200 matrix end-to-end.
//
// Mocking note: bun's mock.module is process-global and persists across test
// files, so we mock ONLY the modules this router actually needs and deliberately
// AVOID mocking shared, widely-imported modules (../config, ../db/schema) whose
// stubs would leak into other suites (e.g. sandboxes.naming.test). The real
// ../config is safe without a DB (cfgJson returns no packs → checkout 400s
// AFTER the gate), so for owner/admin we assert "not 403" rather than a 200 URL.

import { test, expect, mock } from 'bun:test';
import { Hono } from 'hono';

mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } };
  const tx: any = { execute: async () => [] };
  return {
    db: { select: () => chain, execute: async () => [], transaction: async (fn: any) => fn(tx) },
    sql: (s: any) => s, url: '',
  };
});

let setAutoTopupCalls = 0;
let setUsageLimitsCalls = 0;
mock.module('../credits', () => ({
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
  getAccount: async () => ({ balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null }),
  getLedger: async () => [],
  setAutoTopup: async () => { setAutoTopupCalls++; },
  // api/billing.ts now reaches ../autoTopup and ../paymentMethods, which pull more
  // of ../credits. A module mock must cover EVERY export the import GRAPH touches
  // or the whole file fails to load with "Export named ... not found" — so mirror
  // the credits surface here rather than only what this router calls directly.
  setAutoTopupPaymentMethod: async () => {},
  suspendAutoTopup: async () => {},
  clearAutoTopupSuspension: async () => {},
  applyCreditAdjustment: async () => ({ applied: true, balanceMicros: 0, ledgerId: 'cl_test' }),
  addCredits: async () => ({ applied: true, balanceMicros: 0 }),
  useCredits: async () => 0,
  grantTrialCredits: async () => {},
  grantLegacyTrialCredits: async () => ({ applied: true, balanceMicros: 0 }),
}));

mock.module('../billing', () => ({
  getOrgUsage: async () => ({ by_event: {}, total_micros: 0, total_usd: 0 }),
  getOrgUsageFromRollup: async () => ({ by_event: {}, total_micros: 0, total_usd: 0 }),
  getOrgUsageBySandbox: async () => ({ by_sandbox: [] }),
  countSandboxesCreated: async () => 0,
  getOrgUsageSeries: async () => ({ series: [] }),
  getUserSpendMicros: async () => 0, // for ../userSpendLimits (via billing.ts)
}));

mock.module('../spendLimits', () => ({
  // the routes refresh the gate AFTER their transaction commits
  refreshOrgOverLimit: async () => {},
  otherRegionsUsageMicros: async () => 0,
  getUsageLimits: async () => ({ usageLimitMicros: null, usageAlertMicros: null, periodSpendMicros: 0, periodStart: '2026-06-01' }),
  setUsageLimits: async () => { setUsageLimitsCalls++; },
  // Re-exported for ../userSpendLimits (pulled in via billing.ts) — the mock
  // must cover every export the import graph touches or the file fails to load.
  monthStartMs: (now = Date.now()) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); },
}));

const { billingRoute } = await import('./billing');

// Mount under a parent that injects auth + mirrors server.ts's ZodError → 400.
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', billingRoute);

const ORG = 'org_test';
const member        = { orgId: ORG, userId: 'u_member', role: 'org',   orgRole: 'member' };
const orgAdmin      = { orgId: ORG, userId: 'u_admin',  role: 'org',   orgRole: 'admin' };
const orgOwner      = { orgId: ORG, userId: 'u_owner',  role: 'org',   orgRole: 'owner' };
const platformAdmin = { orgId: 'org_admin', userId: null, role: 'admin', orgRole: undefined };

const as = (auth: any) => { currentAuth = auth; };
const post = (path: string, body: any) => app.request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const put  = (path: string, body: any) => app.request(path, { method: 'PUT',  headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const get  = (path: string) => app.request(path);

// ── members are BLOCKED from every money/policy mutation ─────────────────────
test('member cannot POST /checkout (403)', async () => {
  as(member);
  const r = await post('/checkout', { pack_id: 'p10' });
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).error).toContain('owner/admin only');
});

test('member cannot POST /auto-topup (403, mutation not called)', async () => {
  as(member);
  const before = setAutoTopupCalls;
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 5, amount_usd: 20 });
  expect(r.status).toBe(403);
  expect(setAutoTopupCalls).toBe(before); // gate short-circuits before the mutation
});

test('member cannot PUT /limits (403, mutation not called)', async () => {
  as(member);
  const before = setUsageLimitsCalls;
  const r = await put('/limits', { usage_limit_usd: 100 });
  expect(r.status).toBe(403);
  expect(setUsageLimitsCalls).toBe(before);
});

// ── org paperwork is owner/admin, like every other org-money surface ─────────
// A member's Billing tab is their OWN spend and nothing else. An invoice names
// what the organization paid, and a charge row names the card it was taken from,
// so both sit behind the same gate the ledger's money mutations do.
test('member cannot GET /invoices (403)', async () => {
  as(member);
  const r = await get('/invoices');
  expect(r.status).toBe(403);
  expect(((await r.json()) as any).error).toContain('owner/admin only');
});

test('member cannot GET /charges (403)', async () => {
  as(member);
  expect((await get('/charges')).status).toBe(403);
});

// ── members CAN read everything (view stays open) ────────────────────────────
test('member CAN GET /account', async () => { as(member); expect((await get('/account')).status).toBe(200); });
test('member CAN GET /limits',  async () => { as(member); expect((await get('/limits')).status).toBe(200); });
test('member CAN GET /ledger',  async () => { as(member); expect((await get('/ledger')).status).toBe(200); });
test('member CAN GET /usage',   async () => { as(member); expect((await get('/usage')).status).toBe(200); });

// ── owner / admin / platform-admin pass the gate ─────────────────────────────
for (const [label, auth] of [['owner', orgOwner], ['admin', orgAdmin], ['platform-admin', platformAdmin]] as const) {
  // Checkout: the gate passing is what we assert. The real (DB-less) config has
  // no packs, so it 400s on the unknown pack AFTER the gate — anything but 403
  // proves authorization succeeded.
  test(`${label} passes the /checkout gate (not 403)`, async () => {
    as(auth);
    const r = await post('/checkout', { pack_id: 'p10' });
    expect(r.status).not.toBe(403);
  });

  test(`${label} CAN POST /auto-topup`, async () => {
    as(auth);
    const before = setAutoTopupCalls;
    const r = await post('/auto-topup', { enabled: false });
    expect(r.status).toBe(200);
    expect(setAutoTopupCalls).toBe(before + 1);
  });

  test(`${label} CAN PUT /limits`, async () => {
    as(auth);
    const before = setUsageLimitsCalls;
    const r = await put('/limits', { usage_limit_usd: 250 });
    expect(r.status).toBe(200);
    expect(setUsageLimitsCalls).toBe(before + 1);
  });

  test(`${label} CAN GET /invoices and /charges`, async () => {
    as(auth);
    expect((await get('/invoices')).status).toBe(200);
    expect((await get('/charges')).status).toBe(200);
  });
}

// ── an OAuth app's token never changes billing, even with the owner's `*` ────
// canManageBilling() reads the org role, and an OAuth token consented by the
// owner carries orgRole 'owner'. A `*` grant comes off a consent screen any
// anonymously registered client can show, so every mutating method on this
// router answers refuseOAuth's 403 for it; reads stay open.
const oauthOwner = { orgId: ORG, userId: 'u_owner', role: 'org', orgRole: 'owner', oauth: true, apiKeyId: 'oauth:client_x', scopes: ['*'] };
const del = (path: string) => app.request(path, { method: 'DELETE' });

const MUTATIONS: Array<[string, string, any]> = [
  ['POST', '/checkout', { pack_id: 'p10' }],
  ['POST', '/auto-topup', { enabled: true, threshold_usd: 5, amount_usd: 20 }],
  ['PUT', '/limits', { usage_limit_usd: 100000 }],
  ['PUT', '/user-limits/u_member', { limit_usd: 1 }],
  ['POST', '/payment-methods/setup', {}],
  ['POST', '/payment-methods/claim', {}],
  ['POST', '/payment-methods/sync', {}],
  ['POST', '/payment-methods/pm_1/default', {}],
  ['DELETE', '/payment-methods/pm_1', undefined],
  ['POST', '/promotions/redeem', { code: 'G4J42' }],
];

for (const [method, path, body] of MUTATIONS) {
  test(`OAuth token with the owner's * cannot ${method} ${path} (403 oauth_forbidden)`, async () => {
    as(oauthOwner);
    const beforeTopup = setAutoTopupCalls, beforeLimits = setUsageLimitsCalls;
    const r = method === 'DELETE' ? await del(path) : method === 'PUT' ? await put(path, body) : await post(path, body);
    expect(r.status).toBe(403);
    expect(((await r.json()) as any).code).toBe('oauth_forbidden');
    expect(setAutoTopupCalls).toBe(beforeTopup);
    expect(setUsageLimitsCalls).toBe(beforeLimits);
  });
}

test('every mutating route on the router is in the list above', () => {
  const { billingRoute } = require('./billing');
  const mutating = new Set<string>((billingRoute.routes as any[])
    .filter((r) => r.method !== 'GET' && r.method !== 'ALL')
    .map((r) => `${r.method} ${r.path.replace(/:id/g, 'pm_1').replace(/:userId/g, 'u_member')}`));
  const listed = new Set(MUTATIONS.map(([m, p]) => `${m} ${p}`));
  expect(mutating.size).toBe(MUTATIONS.length);
  expect([...mutating].filter((k) => !listed.has(k))).toEqual([]);
});

test('an OAuth token can still READ billing', async () => {
  as(oauthOwner);
  expect((await get('/account')).status).toBe(200);
  expect((await get('/limits')).status).toBe(200);
  expect((await get('/ledger')).status).toBe(200);
  expect((await get('/usage')).status).toBe(200);
});

test('the same owner with a session or API key is not refused', async () => {
  as(orgOwner);
  const before = setUsageLimitsCalls;
  const r = await put('/limits', { usage_limit_usd: 250 });
  expect(r.status).toBe(200);
  expect(setUsageLimitsCalls).toBe(before + 1);
});
