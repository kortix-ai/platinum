// The operator levers for monthly usage statements: who may pull them, which
// months they accept, and that a dry run never reaches Stripe or writes.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/usageInvoicesAdmin.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';

const state = {
  enabled: true,
  calls: [] as any[],
  issue: { status: 'issued', invoice_id: 'in_1', number: 'USG-1' } as any,
  audits: [] as any[],
};

mock.module('../usageInvoices', () => ({
  STATEMENT_DELAY_MS: 6 * 3600_000,
  usageInvoicesEnabled: () => state.enabled,
  previewStatement: async (org: string, month: number, opts: any) => {
    state.calls.push(['preview', org, month, opts]);
    return { org_id: org, month: 'x', regions: [], global_usd: 0, reported_usd: 0, complete: false, lines: [], usage_cents: 0 };
  },
  reportRegionUsage: async (org: string, month: number) => { state.calls.push(['report', org, month]); return { region: 'home', total_micros: 1_500_000, usage: {} }; },
  issueStatement: async (org: string, month: number) => { state.calls.push(['issue', org, month]); return state.issue; },
  chargedMicros: async (org: string, month: number) => { state.calls.push(['charged', org, month]); return 40_500_000; },
  chargedInFull: (charged: number, p: any) => charged >= Math.round(p.reported_usd * 1e6),
}));
mock.module('../stripe', () => ({ billingConfigured: () => true, getStripe: () => { throw new Error('no Stripe in this test'); } }));
mock.module('../audit', () => ({ auditRaw: async (row: any) => { state.audits.push(row); } }));

const { usageInvoicesAdminRoute } = await import('./usageInvoicesAdmin');

let auth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', auth); await next(); });
app.route('/', usageInvoicesAdminRoute);
const post = (p: string, b: any) => app.request(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });

const ADMIN = { role: 'admin', apiKeyId: 'env' };
const thisMonth = () => new Date().toISOString().slice(0, 7);
const nextMonthKey = () => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 7); };

beforeEach(() => {
  state.enabled = true;
  auth = ADMIN;
  state.calls = [];
  state.audits = [];
  state.issue = { status: 'issued', invoice_id: 'in_1', number: 'USG-1' };
});

test('only an admin credential reaches either lever', async () => {
  auth = { role: 'org', orgId: 'org_a', orgRole: 'owner' };
  expect((await post('/billing/usage-invoices', { org_id: 'org_a', month: '2026-11', dry_run: true })).status).toBe(403);
  expect((await post('/billing/usage-invoices/report', { org_id: 'org_a', month: '2026-11' })).status).toBe(403);
  expect(state.calls).toEqual([]);
});

test('a dry run previews with THIS region read live, and touches nothing', async () => {
  const r = await post('/billing/usage-invoices', { org_id: 'org_a', month: '2026-11', dry_run: true });
  expect(r.status).toBe(200);
  const b = await r.json() as any;
  expect(b.dry_run).toBe(true);
  // What the ledger charged, beside the lines: a statement is raised only when it covers them.
  expect(b.charged_usd).toBe(40.5);
  expect(b.charged_in_full).toBe(true);
  expect(state.calls).toEqual([['preview', 'org_a', Date.UTC(2026, 10, 1), { live: true }], ['charged', 'org_a', Date.UTC(2026, 10, 1)]]);
  expect(state.audits).toEqual([]);
});

test('the current month can only be previewed; a future or malformed month is refused', async () => {
  expect((await post('/billing/usage-invoices', { org_id: 'org_a', month: thisMonth(), dry_run: true })).status).toBe(200);
  expect((await post('/billing/usage-invoices', { org_id: 'org_a', month: thisMonth() })).status).toBe(400);
  expect((await post('/billing/usage-invoices/report', { org_id: 'org_a', month: thisMonth() })).status).toBe(400);
  expect((await post('/billing/usage-invoices', { org_id: 'org_a', month: nextMonthKey(), dry_run: true })).status).toBe(400);
  for (const month of ['2026-13', '2026-1', 'November', 202611]) {
    expect((await post('/billing/usage-invoices', { org_id: 'org_a', month, dry_run: true })).status).toBe(400);
  }
  expect((await post('/billing/usage-invoices', { month: '2026-11' })).status).toBe(400);
});

test('raising one records this region\'s share FIRST, then issues, and audits who did it', async () => {
  const r = await post('/billing/usage-invoices', { org_id: 'org_a', month: '2026-11' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ status: 'issued', invoice_id: 'in_1', number: 'USG-1' });
  expect(state.calls.map((c) => c[0])).toEqual(['report', 'issue']);
  expect(state.audits[0]).toMatchObject({ orgId: 'org_a', action: 'billing.admin_usage_statement', metadata: { outcome: 'issued' } });
});

test('a month another region has not reported yet is a 409 that says what to do', async () => {
  state.issue = { status: 'incomplete', preview: { complete: false } };
  const r = await post('/billing/usage-invoices', { org_id: 'org_a', month: '2026-11' });
  expect(r.status).toBe(409);
  const b = await r.json() as any;
  expect(b.code).toBe('incomplete');
  expect(b.error).toContain('/internal/admin/billing/usage-invoices/report');
});

test('the report lever records this region\'s share only', async () => {
  const r = await post('/billing/usage-invoices/report', { org_id: 'org_a', month: '2026-11' });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ org_id: 'org_a', month: '2026-11', region: 'home', total_usd: 1.5 });
  expect(state.calls.map((c) => c[0])).toEqual(['report']);
});

test('a hand-raised statement respects the org\'s own opt-out', async () => {
  state.enabled = false;
  const r = await post('/billing/usage-invoices', { org_id: 'org_a', month: '2026-11' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('not_enabled');
  expect(state.calls).toEqual([]);
});
