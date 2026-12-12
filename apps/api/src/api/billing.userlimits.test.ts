// Tests for the per-user spend-limit endpoints on the billing router.
//   GET  /user-limits          owner/admin only; lists members + caps + spend
//   PUT  /user-limits/:userId  owner/admin only; validates Σ(caps) <= org cap
//   GET  /limits               now also returns the caller's own cap + spend
//
// Mocking note (same discipline as billing.access.test.ts): bun's mock.module is
// process-global, so we mock ONLY this router's direct deps and avoid touching
// shared modules like ../config whose stubs leak into other suites.

import { test, expect, mock, afterEach } from 'bun:test';
import { Hono } from 'hono';

// db.execute drives the members list (GET) + the member-existence check (PUT).
// Tests flip `dbRows` to simulate "not a member" (empty) for the 404 case.
let dbRows: any[] = [{ user_id: 'u_member', role: 'member', name: 'Mem', email: 'mem@x.io', usage_limit_micros: 500_000_000 }];
mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } };
  // transaction(): the spend-cap routes now do their Sigma check and their write
  // inside one advisory-locked transaction, so the mock has to hand back an
  // executor. Same execute() the outer handle uses.
  const tx: any = { execute: async () => dbRows };
  return {
    db: { select: () => chain, execute: async () => dbRows, transaction: async (fn: any) => fn(tx) },
    sql: (s: any) => s, url: '',
  };
});

mock.module('../credits', () => ({
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
  getAccount: async () => ({ balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null }),
  getLedger: async () => [],
  setAutoTopup: async () => {},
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
}));

// Org cap = $500 (500e6 µ$). Used for the validation math.
mock.module('../spendLimits', () => ({
  // the routes refresh the gate AFTER their transaction commits
  refreshOrgOverLimit: async () => {},
  otherRegionsUsageMicros: async () => 0,
  getUsageLimits: async () => ({ usageLimitMicros: 500_000_000, usageAlertMicros: null, periodSpendMicros: 0, periodStart: '2026-06-01' }),
  setUsageLimits: async () => {},
}));

// Controllable per-user limit layer.
let otherCapsMicros = 0;        // Σ of OTHER members' caps, for /user-limits validation
let allCapsMicros = 0;          // Σ of ALL members' caps, for /limits validation
let setUserLimitCalls: any[] = [];
mock.module('../userSpendLimits', () => ({
  refreshUserOverLimit: async () => {},
  getUserLimit: async (_o: string, userId: string) => ({
    usageLimitMicros: userId === 'u_capped' ? 50_000_000 : null,
    periodSpendMicros: 12_340_000,
    periodStart: '2026-06-01',
  }),
  setUserLimit: async (o: string, u: string, micros: number | null) => { setUserLimitCalls.push({ o, u, micros }); },
  sumOtherUserLimitMicros: async () => otherCapsMicros,
  sumUserLimitMicros: async () => allCapsMicros,
  // GET /user-limits reads every member's cap + spend in TWO grouped queries now,
  // instead of an unbounded Promise.all of two queries per member. Mirror the real
  // shape: a Map keyed by user id, absent entry == no cap.
  // Same per-user values getUserLimit above returns, so the bulk path and the
  // single-read path agree. Keyed on whatever member ids the db mock yields.
  getUserLimitsBulk: async () => ({
    byUser: new Map(dbRows.map((r: any) => [r.user_id, {
      usageLimitMicros: r.user_id === 'u_capped' ? 50_000_000 : null,
      periodSpendMicros: 12_340_000,
      periodStart: '2026-06-01',
    }])),
  }),
}));

const { billingRoute } = await import('./billing');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', billingRoute);

// bun's mock.module is process-global, so the per-user mocks here are shared with
// other suites that import the billing router (e.g. billing.access.test.ts). Reset
// the mutable validation counters after every test so a value set here can't leak
// into another file's PUT /limits / PUT /user-limits assertions.
afterEach(() => { otherCapsMicros = 0; allCapsMicros = 0; });

const ORG = 'org_test';
const member = { orgId: ORG, userId: 'u_member', role: 'org', orgRole: 'member' };
const owner  = { orgId: ORG, userId: 'u_owner',  role: 'org', orgRole: 'owner' };
const as = (a: any) => { currentAuth = a; };
const get = (p: string) => app.request(p);
const put = (p: string, b: any) => app.request(p, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

// ── access control ───────────────────────────────────────────────────────────
test('member cannot GET /user-limits (403)', async () => {
  as(member);
  expect((await get('/user-limits')).status).toBe(403);
});

test('member cannot PUT /user-limits/:id (403)', async () => {
  as(member);
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 10 });
  expect(r.status).toBe(403);
  expect(setUserLimitCalls.length).toBe(before);
});

// ── owner happy paths ────────────────────────────────────────────────────────
test('owner GET /user-limits returns members + org cap', async () => {
  as(owner);
  dbRows = [{ user_id: 'u_member', role: 'member', name: 'Mem', email: 'mem@x.io' }];
  const r = await get('/user-limits');
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.org_limit_usd).toBe(500);
  expect(body.members[0].user_id).toBe('u_member');
  expect(body.members[0].period_spend_usd).toBeCloseTo(12.34, 2);
});

test('owner PUT within org cap succeeds', async () => {
  as(owner);
  // carries the org cap too: the route reads usage_limit_micros on the SAME
  // transaction now, instead of through getUsageLimits on the outer pool.
  dbRows = [{ role: 'member', usage_limit_micros: 500_000_000 }];          // member-exists check passes
  otherCapsMicros = 400_000_000; // others use $400 of the $500 org cap
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 50 }); // 400 + 50 = 450 <= 500 ✓
  expect(r.status).toBe(200);
  expect(setUserLimitCalls.length).toBe(before + 1);
  expect(setUserLimitCalls.at(-1).micros).toBe(50_000_000);
});

// ── validation: sum of caps must not exceed the org cap ──────────────────────
test('owner PUT that over-allocates the org cap is rejected (400)', async () => {
  as(owner);
  // carries the org cap too: the route reads usage_limit_micros on the SAME
  // transaction now, instead of through getUsageLimits on the outer pool.
  dbRows = [{ role: 'member', usage_limit_micros: 500_000_000 }];
  otherCapsMicros = 400_000_000; // others already $400
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: 200 }); // 400 + 200 = 600 > 500 ✗
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('exceeds org cap');
  expect(setUserLimitCalls.length).toBe(before); // nothing written
});

test('owner PUT for a non-member is 404', async () => {
  as(owner);
  dbRows = []; // member-exists check fails
  const r = await put('/user-limits/u_ghost', { limit_usd: 10 });
  expect(r.status).toBe(404);
});

test('clearing a cap (null) skips org-cap validation', async () => {
  as(owner);
  // carries the org cap too: the route reads usage_limit_micros on the SAME
  // transaction now, instead of through getUsageLimits on the outer pool.
  dbRows = [{ role: 'member', usage_limit_micros: 500_000_000 }];
  otherCapsMicros = 999_000_000; // even wildly over — null should bypass the check
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_member', { limit_usd: null });
  expect(r.status).toBe(200);
  expect(setUserLimitCalls.at(-1).micros).toBe(null);
  expect(setUserLimitCalls.length).toBe(before + 1);
});

// ── owners can't be capped ───────────────────────────────────────────────────
test('owner PUT a cap on an OWNER is rejected (400)', async () => {
  as(owner);
  dbRows = [{ role: 'owner' }];   // target is an owner
  const before = setUserLimitCalls.length;
  const r = await put('/user-limits/u_owner2', { limit_usd: 10 });
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('owners cannot be capped');
  expect(setUserLimitCalls.length).toBe(before);
});

test('clearing a cap on an owner (null) is allowed', async () => {
  as(owner);
  dbRows = [{ role: 'owner' }];
  const r = await put('/user-limits/u_owner2', { limit_usd: null });
  expect(r.status).toBe(200);
});

// ── input bounds ─────────────────────────────────────────────────────────────
test('PUT cap of 0 is rejected (must be positive; use null to clear)', async () => {
  as(owner);
  // carries the org cap too: the route reads usage_limit_micros on the SAME
  // transaction now, instead of through getUsageLimits on the outer pool.
  dbRows = [{ role: 'member', usage_limit_micros: 500_000_000 }];
  expect((await put('/user-limits/u_member', { limit_usd: 0 })).status).toBe(400);
});

// ── org cap can't drop below allocated member caps ───────────────────────────
test('PUT /limits below Σ(member caps) is rejected (400)', async () => {
  as(owner);
  allCapsMicros = 300_000_000;      // $300 allocated across members
  const r = await put('/limits', { usage_limit_usd: 1 }); // $1 < $300 ✗
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('below allocated');
});

test('PUT /limits at/above Σ(member caps) succeeds', async () => {
  as(owner);
  allCapsMicros = 300_000_000;
  expect((await put('/limits', { usage_limit_usd: 500 })).status).toBe(200); // $500 >= $300 ✓
});

// ── GET /limits exposes the caller's own cap + spend ─────────────────────────
test('GET /limits includes my_limit_usd + my_period_spend_usd', async () => {
  as({ orgId: ORG, userId: 'u_capped', role: 'org', orgRole: 'member' });
  const r = await get('/limits');
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.my_limit_usd).toBe(50);          // u_capped has a $50 cap
  expect(body.my_period_spend_usd).toBeCloseTo(12.34, 2);
});
