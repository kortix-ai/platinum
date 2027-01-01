// PUT /v1/billing/limits — the soft alert must stay BELOW the hard limit.
//
// Rule under test: the spend gate 402s every spend-increasing request once spend
// reaches the hard limit, so an alert at or above the limit can never be crossed
// and its one informational email never fires. (The 50/80/90/100%-of-limit
// threshold emails are a separate mechanism and are unaffected.) The endpoint
// used to accept such a pair silently — e.g. limit $100 with alert $1299.
//
//   • caller names an alert >= the limit        → 400, nothing written
//   • caller names an alert < the limit          → accepted
//   • caller only LOWERS the limit under the      → accepted, stored alert clamped
//     stored alert                                 to 90% of the new limit,
//                                                  `usage_alert_clamped: true`
//   • caller CLEARS the limit (null)             → accepted, no invariant to hold
//
// Mocking note (same discipline as billing.access.test.ts): bun's mock.module is
// process-global, so we mock ONLY this router's direct deps and avoid touching
// shared modules like ../config whose stubs leak into other suites.

import { test, expect, mock, beforeEach } from 'bun:test';
import { Hono } from 'hono';

mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([]); } };
  // Σ(member caps) reads through the transaction executor; no rows == $0
  // allocated, so that check never interferes with the alert-vs-limit one.
  // The route re-reads the stored thresholds under its lock; answer that read
  // from the same `stored` the getUsageLimits fake below serves.
  const tx: any = {
    execute: async (q: any) => {
      if (!JSON.stringify(q).includes('usage_limit_micros')) return [];
      const cur = (globalThis as any).__limitsStored();
      return [{ usage_limit_micros: cur.usageLimitMicros, usage_alert_micros: cur.usageAlertMicros }];
    },
  };
  return {
    db: { select: () => chain, execute: async () => [], transaction: async (fn: any) => fn(tx) },
    sql: (s: any) => s, url: '',
  };
});

mock.module('../credits', () => ({
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
  getAccount: async () => ({ balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null }),
  getLedger: async () => [],
  setAutoTopup: async () => {},
  // A module mock must cover EVERY export the import GRAPH touches (billing.ts
  // pulls ../autoTopup and ../paymentMethods, which pull more of ../credits) or
  // the whole file fails to load with "Export named ... not found".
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

// The org's CURRENTLY STORED thresholds, in µ$. Tests set these to stand for the
// row a PUT is merging into, and read `writes` to see what was persisted.
let stored: { usageLimitMicros: number | null; usageAlertMicros: number | null } =
  { usageLimitMicros: null, usageAlertMicros: null };
let writes: { limit: number | null; alert: number | null }[] = [];
(globalThis as any).__limitsStored = () => stored;

mock.module('../spendLimits', () => ({
  // the routes refresh the gate AFTER their transaction commits
  refreshOrgOverLimit: async () => {},
  otherRegionsUsageMicros: async () => 0,
  getUsageLimits: async () => ({
    usageLimitMicros: stored.usageLimitMicros,
    usageAlertMicros: stored.usageAlertMicros,
    periodSpendMicros: 0,
    periodStart: '2026-09-01',
  }),
  setUsageLimits: async (_org: string, limit: number | null, alert: number | null) => {
    writes.push({ limit, alert });
  },
  // Re-exported for ../userSpendLimits (pulled in via billing.ts).
  monthStartMs: (now = Date.now()) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); },
}));

const { billingRoute } = await import('./billing');

// Mount under a parent that injects auth + mirrors server.ts's ZodError → 400.
let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((e: any, c: any) => {
  if (e?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: e.issues ?? null }, 400);
  return c.json({ error: String(e?.message ?? e), code: 'internal' }, 500);
});
app.route('/', billingRoute);

const ORG = 'org_test';
const owner = { orgId: ORG, userId: 'u_owner', role: 'org', orgRole: 'owner' };
const put = (body: any) => app.request('/limits', {
  method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

const USD = 1_000_000;

// mock.module is process-global; reset the mutable state so nothing leaks into
// (or in from) another suite that mounts this router.
beforeEach(() => {
  currentAuth = owner;
  stored = { usageLimitMicros: null, usageAlertMicros: null };
  writes = [];
});

// ── an explicitly named alert at/above the limit is refused ──────────────────
test('alert above the limit in the same PUT is refused (400, nothing written)', async () => {
  const r = await put({ usage_limit_usd: 100, usage_alert_usd: 1299 });
  expect(r.status).toBe(400);
  const body = (await r.json()) as any;
  expect(body.code).toBe('bad_request');
  expect(body.error).toContain('$1299.00');  // both values named
  expect(body.error).toContain('$100.00');
  expect(body.error).toContain('must be below');
  expect(writes).toEqual([]);                 // refused BEFORE the write
});

test('alert exactly AT the limit is refused (400)', async () => {
  const r = await put({ usage_limit_usd: 100, usage_alert_usd: 100 });
  expect(r.status).toBe(400);
  expect(writes).toEqual([]);
});

test('alert above the STORED limit is refused even when the PUT omits the limit', async () => {
  stored = { usageLimitMicros: 100 * USD, usageAlertMicros: 50 * USD };
  const r = await put({ usage_alert_usd: 120 });
  expect(r.status).toBe(400);
  expect(writes).toEqual([]);
});

// ── the good shape is untouched ──────────────────────────────────────────────
test('alert below the limit is accepted and persisted as sent', async () => {
  const r = await put({ usage_limit_usd: 100, usage_alert_usd: 80 });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.usage_limit_usd).toBe(100);
  expect(body.usage_alert_usd).toBe(80);
  expect(body.usage_alert_clamped).toBe(false);
  expect(writes).toEqual([{ limit: 100 * USD, alert: 80 * USD }]);
});

test('a limit-only PUT with a stored alert already below it is unchanged', async () => {
  stored = { usageLimitMicros: 100 * USD, usageAlertMicros: 50 * USD };
  const r = await put({ usage_limit_usd: 200 });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.usage_limit_usd).toBe(200);
  expect(body.usage_alert_usd).toBe(50);      // carried through untouched
  expect(body.usage_alert_clamped).toBe(false);
  expect(writes).toEqual([{ limit: 200 * USD, alert: 50 * USD }]);
});

// ── lowering the limit under the stored alert clamps, it does not refuse ─────
test('lowering the limit below the stored alert clamps the alert and says so', async () => {
  stored = { usageLimitMicros: 2000 * USD, usageAlertMicros: 1299 * USD };
  const r = await put({ usage_limit_usd: 100 });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.usage_limit_usd).toBe(100);
  expect(body.usage_alert_usd).toBe(90);      // 90% of the new limit
  expect(body.usage_alert_clamped).toBe(true);
  expect(writes).toEqual([{ limit: 100 * USD, alert: 90 * USD }]);
});

// ── clearing keeps working ───────────────────────────────────────────────────
test('clearing the limit with a stored alert above it is accepted', async () => {
  stored = { usageLimitMicros: 100 * USD, usageAlertMicros: 1299 * USD };
  const r = await put({ usage_limit_usd: null });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.usage_limit_usd).toBeNull();
  expect(body.usage_alert_usd).toBe(1299);    // no limit == no invariant
  expect(body.usage_alert_clamped).toBe(false);
  expect(writes).toEqual([{ limit: null, alert: 1299 * USD }]);
});

test('clearing the alert under a limit is accepted', async () => {
  stored = { usageLimitMicros: 100 * USD, usageAlertMicros: 90 * USD };
  const r = await put({ usage_alert_usd: null });
  expect(r.status).toBe(200);
  const body = (await r.json()) as any;
  expect(body.usage_alert_usd).toBeNull();
  expect(writes).toEqual([{ limit: 100 * USD, alert: null }]);
});
