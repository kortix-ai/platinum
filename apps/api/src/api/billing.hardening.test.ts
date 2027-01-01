// Billing router hardening — the 500s, the cross-org read, and the money gate.
//
// Each test pins a defect that was live:
//   • `?limit=abc` → `LIMIT NaN` → PG 22P02 → 500, and
//     `?since_ms=9999999999999999` → `new Date(...).toISOString()` RangeError → 500;
//   • the checkout-session cache was keyed on the session id ALONE and returned the
//     hit BEFORE the metadata.org_id check, so within the 5s TTL an owner/admin of
//     any other org could read a foreign session's state and its `resume_url` —
//     a live Stripe Checkout bearer link;
//   • a pack with a non-numeric bonus_pct made credit_micros NaN, Stripe charged,
//     the webhook 200'd, and the customer got nothing;
//   • the 502 interpolated Stripe's error text, so a misconfigured CP told a paying
//     customer to "Set it in apps/api/.env";
//   • `{enabled:false}` alone silently wiped the stored threshold and amount.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/billing.hardening.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const state: any = {
  packs: [{ id: 'starter', usd: 10 }] as any[],
  custom: { enabled: true, min_usd: 5, max_usd: 1000 },
  account: null as any,
  cards: [] as any[],
  createOrderCalls: [] as any[],
  createOrderImpl: null as null | ((a: any) => Promise<any>),
  sessionCreate: [] as any[],
  customerUpdates: [] as any[],
  sessionCreateImpl: null as null | ((a: any) => Promise<any>),
  sessionRetrieve: null as null | ((id: string, params?: any) => Promise<any>),
  executed: [] as any[],
  retrieveCount: 0,
  ledgerRows: [] as any[],
  ledgerCalls: [] as any[],
  usageCalls: [] as any[],
  usageEx: undefined as unknown,
  otherEx: undefined as unknown,
  setAutoTopupCalls: [] as any[],
  setPmCalls: [] as any[],
  recoverCalls: [] as string[],
  recoverResult: null as any,
  detachCalls: [] as any[],
  defaultCalls: [] as any[],
  syncCalls: [] as any[],
  claimCalls: [] as any[],
  claimCard: null as any,
  claimAlready: false,
  pageCalls: [] as any[],
  billingConfigured: true,
  orderBySession: {} as Record<string, any>,
  enforced: false,
  postpaid: false,
  // Invoices the mirror holds, and what Stripe returns for a fresh retrieve.
  invoiceRows: [] as any[],
  stmtCalls: [] as any[],
  stmtIssued: null as any,
  stmtCharged: 2_500_000,
  invoiceRetrieve: [] as string[],
  invoiceRetrieveImpl: null as null | ((id: string) => Promise<any>),
};

const pgDialect = new PgDialect();
mock.module('../db/client', () => {
  const chain: any = { from() { return this; }, where() { return this; }, limit() { return Promise.resolve([{ orgId: 'org_a', stripeCustomerId: 'cus_1' }]); } };
  return {
    db: { select: () => chain, execute: async (q: any) => {
      state.executed.push(q);
      // getInvoice(org, id): answer like the real table, scoped by BOTH params.
      let r: { sql: string; params: any[] } | null = null;
      try { r = pgDialect.sqlToQuery(q); } catch { /* not a drizzle query */ }
      if (r && r.sql.includes('FROM billing_invoices') && r.sql.includes('org_id =')) {
        return state.invoiceRows.filter((row: any) => r!.params.includes(row.id) && r!.params.includes(row.org_id));
      }
      return state.ledgerRows;
    } },
    sql: (s: any) => s, url: '',
  };
});

// SNAPSHOT the real module before mocking it. `{ ...(await import(...)) }` copies
// the live bindings NOW; reading `realConfig.cfgNumber` from inside the factory
// would instead read the ALREADY-MOCKED export, and the delegation would recurse
// into itself forever (a silent CPU spin that looks exactly like a hung test).
const cfg = { ...(await import('../config')) };
mock.module('../config', () => ({
  ...cfg,
  cfgJson: (k: string) => (k === 'billing.credit_packs' ? state.packs : (k === 'billing.custom_amount' ? state.custom : cfg.cfgJson(k))),
}));

mock.module('../billingGate', () => ({
  billingEnforcedFor: async () => state.enforced,
  orgIsPostpaid: async () => state.postpaid,
}));

// The real allowlist is read from PT_DASHBOARD_ORIGINS at import time, which a
// test cannot set after the fact. Pin one dashboard origin instead.
mock.module('../dashboardOrigins', () => ({
  DASHBOARD_ORIGINS: ['https://dash.example'],
  isDashboardOrigin: (o: string) => o === 'https://dash.example',
  dashboardCorsHeaders: () => null,
}));

mock.module('../stripe', () => ({
  billingConfigured: () => state.billingConfigured,
  getStripe: () => ({
    customers: {
      create: async () => ({ id: 'cus_1' }),
      update: async (id: string, a: any) => { state.customerUpdates.push({ id, ...a }); return { id }; },
    },
    invoices: {
      retrieve: async (id: string) => {
        state.invoiceRetrieve.push(id);
        if (state.invoiceRetrieveImpl) return state.invoiceRetrieveImpl(id);
        return { id, status: 'paid', invoice_pdf: 'https://pay.stripe.com/invoice/fresh/pdf', hosted_invoice_url: 'https://invoice.stripe.com/i/fresh', metadata: {} };
      },
    },
    checkout: {
      sessions: {
        create: async (a: any) => {
          state.sessionCreate.push(a);
          if (state.sessionCreateImpl) return state.sessionCreateImpl(a);
          return { id: 'cs_new', url: 'https://checkout.stripe.com/c/pay/cs_new' };
        },
        retrieve: async (id: string, params?: any) => {
          state.retrieveCount++;
          if (state.sessionRetrieve) return state.sessionRetrieve(id, params);
          return { id, status: 'open', url: 'https://checkout.stripe.com/RESUME', metadata: { org_id: 'org_a' } };
        },
      },
    },
  }),
}));

// billing.ts imports getTierStatus from ../tierUpgrade; stub it so the real engine
// (which imports addCredits from the mocked ../credits below) isn't loaded here.
mock.module('../usageInvoices', () => ({
  STATEMENT_DELAY_MS: 6 * 3600_000,
  previewStatement: async (org: string, month: number, opts: any) => {
    state.stmtCalls.push([org, month, !!opts?.live]);
    return {
      org_id: org, month: 'x', regions: [], global_usd: 2.5, reported_usd: 2.5, missing_regions: [], complete: true,
      usage_cents: 250,
      lines: [
        { description: 'Compute: 10 vCPU-hours', amount_cents: 200, keys: ['sandbox.uptime/cpu'] },
        { description: 'Memory: 40 GiB-hours', amount_cents: 50, keys: ['sandbox.uptime/ram_gib'] },
        { description: 'Charged to your Platinum credit balance', amount_cents: -250, keys: [] },
      ],
    };
  },
  issuedStatement: async () => state.stmtIssued,
  chargedMicros: async () => state.stmtCharged,
  chargedInFull: (charged: number, p: any) => charged >= Math.round(p.reported_usd * 1e6) - 10_000,
}));

mock.module('../tierUpgrade', () => ({
  getTierStatus: async () => ({ enabled: false, managed: false, currentTier: 'free', limits: {} }),
}));

mock.module('../credits', () => ({
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
  getAccount: async (orgId: string) => state.account ?? {
    orgId, balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null,
    autoTopupAmountMicros: null, autoTopupPaymentMethodId: null,
    autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null,
  },
  getLedger: async (orgId: string, limit?: number) => { state.ledgerCalls.push(limit); return []; },
  setAutoTopup: async (...a: any[]) => {
    state.setAutoTopupCalls.push(a);
    // Reflect the write back into the account the handler re-reads, so the echoed
    // response is the stored state rather than a stale fixture.
    const [, enabled, thresholdMicros, amountMicros] = a;
    state.account = {
      ...state.account,
      autoTopupEnabled: enabled,
      autoTopupThresholdMicros: thresholdMicros,
      autoTopupAmountMicros: amountMicros,
    };
  },
  setAutoTopupPaymentMethod: async (...a: any[]) => { state.setPmCalls.push(a); },
}));

mock.module('../billing', () => ({
  getOrgUsage: async (o: string, since?: number) => { state.usageCalls.push(['usage', since]); return { by_event: {}, total_micros: 0, total_usd: 0 }; },
  // The route reads usage through the rollup-backed reader now (billing.ts); it is the same usage read.
  getOrgUsageFromRollup: async (o: string, since?: number, ex?: unknown) => { state.usageCalls.push(['usage', since]); state.usageEx = ex; return { by_event: {}, total_micros: 0, total_usd: 0 }; },
  getOrgUsageBySandbox: async (o: string, since?: number, limit?: number) => { state.usageCalls.push(['by_sandbox', since, limit]); return { by_sandbox: [] }; },
  countSandboxesCreated: async () => 0,
  getOrgUsageSeries: async (o: string, since?: number) => { state.usageCalls.push(['series', since]); return { series: [] }; },
  getUserSpendMicros: async () => 0,
}));

mock.module('../spendLimits', () => ({
  // the routes refresh the gate AFTER their transaction commits
  refreshOrgOverLimit: async () => {},
  getUsageLimits: async () => ({ usageLimitMicros: null, usageAlertMicros: null, periodSpendMicros: 0, periodStart: '2026-07-01' }),
  setUsageLimits: async () => {},
  otherRegionsUsageMicros: async (o: string, since: number, ex?: unknown) => { state.otherEx = ex; return 0; },
  monthStartMs: (now = Date.now()) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); },
}));

// validateQuote IS the gate under test, so keep the real implementation and stub
// only the DB-backed functions around it.
const realOrders = await import('../billingOrders');
mock.module('../billingOrders', () => ({
  ...realOrders,
  createOrder: async (a: any) => {
    state.createOrderCalls.push(a);
    if (state.createOrderImpl) return state.createOrderImpl(a);
    return { id: 'bo_new', orgId: a.orgId, quotedChargeCents: a.quotedChargeCents, quotedCreditMicros: a.quotedCreditMicros, currency: 'usd', packId: a.packId, state: 'quoted', packSnapshot: a.packSnapshot ?? {}, stripeSessionId: null, stripeCustomerId: a.stripeCustomerId ?? null, createdBy: a.createdBy ?? null, createdAt: new Date(), updatedAt: new Date() };
  },
  attachSession: async () => {},
  listOrders: async () => [],
  getOrderBySession: async (id: string) => state.orderBySession?.[id] ?? null,
}));

mock.module('../paymentMethods', () => ({
  listPaymentMethods: async () => state.cards,
  listPaymentMethodsPage: async (_org: string, o: { limit: number; offset: number }) => {
    state.pageCalls.push(o);
    return { cards: state.cards.slice(o.offset, o.offset + o.limit), total: state.cards.length };
  },
  getPaymentMethod: async (org: string, id: string) => state.cards.find((k: any) => k.id === id) ?? null,
  getPaymentMethodById: async (id: string) => state.cards.find((k: any) => k.id === id) ?? null,
  detachPaymentMethod: async (org: string, card: any) => {
    state.detachCalls.push([org, card.id]);
    return { card, autoTopupDisabled: true, reason: 'auto top-up was turned off because it was funded by this card', alreadyGoneAtStripe: false };
  },
  setDefaultPaymentMethod: async (org: string, id: string) => {
    state.defaultCalls.push([org, id]);
    const card = state.cards.find((k: any) => k.id === id && !k.detachedAt);
    return card ? { ...card, isDefault: true } : null;
  },
  syncPaymentMethodsFromStripe: async (org: string, cus: string) => {
    state.syncCalls.push([org, cus]);
    return { cards: state.cards, duplicatesRemoved: 2, prunedRows: 0 };
  },
  claimCardFromSetupSession: async (session: any) => {
    state.claimCalls.push(session.id);
    return { card: state.claimCard, alreadyOnFile: state.claimAlready };
  },
  cardPublic: (c: any) => (c ? { id: c.id, brand: c.brand, last4: c.last4, exp_month: c.expMonth, exp_year: c.expYear, is_default: c.isDefault, created_at: c.createdAt } : null),
}));

mock.module('../autoTopup', () => ({
  topupBoundsUsd: () => ({ min_usd: 5, max_usd: 2000, min_gap_usd: 10 }),
  recoverAutoTopup: async (o: string) => { state.recoverCalls.push(o); return state.recoverResult ?? { cleared: true, canceled: 0 }; },
  autoTopupStatus: async () => {
    if (state.statusThrows) throw new Error('topup_attempts unavailable');
    return { available: true, dailyCapUsd: 500, charged24hUsd: 0, capPausedUntil: null };
  },
}));

const { billingRoute, finiteInt } = await import('./billing');
// The REAL token bucket is left in place (the throttle is a real defence worth
// exercising), so drop its state between tests or the 6th checkout in the file
// 429s and every later assertion measures the limiter instead of the code.
const { __resetBucketsForTest } = await import('../rateLimit');

let currentAuth: any;
const app = new Hono<{ Variables: { auth: any } }>();
app.use('*', async (c, next) => { c.set('auth', currentAuth); await next(); });
app.onError((err: any, c: any) => {
  if (err?.name === 'ZodError') return c.json({ error: 'invalid request body', code: 'bad_request', issues: err.issues ?? null }, 400);
  return c.json({ error: String(err?.message ?? err), code: 'internal' }, 500);
});
app.route('/', billingRoute);

const OWNER_A = { orgId: 'org_a', userId: 'u_owner', role: 'org', orgRole: 'owner' };
const OWNER_B = { orgId: 'org_b', userId: 'u_owner_b', role: 'org', orgRole: 'owner' };
const MEMBER_A = { orgId: 'org_a', userId: 'u_member', role: 'org', orgRole: 'member' };

const as = (a: any) => { currentAuth = a; };
const get = (p: string) => app.request(p);
const post = (p: string, b: any, headers: Record<string, string> = {}) =>
  app.request(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(b) });
const del = (p: string) => app.request(p, { method: 'DELETE' });

const CARD = {
  id: 'pm_row1', orgId: 'org_a', stripePaymentMethodId: 'pm_s1', stripeCustomerId: 'cus_1',
  brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, isDefault: true,
  detachedAt: null, createdAt: new Date(),
};

beforeEach(() => {
  __resetBucketsForTest();
  as(OWNER_A);
  state.packs = [{ id: 'starter', usd: 10 }];
  state.custom = { enabled: true, min_usd: 5, max_usd: 1000 };
  state.account = null;
  state.cards = [];
  state.createOrderCalls = [];
  state.createOrderImpl = null;
  state.sessionCreate = [];
  state.customerUpdates = [];
  state.sessionCreateImpl = null;
  state.sessionRetrieve = null;
  state.retrieveCount = 0;
  state.executed = [];
  state.ledgerRows = [];
  state.ledgerCalls = [];
  state.usageCalls = [];
  state.usageEx = undefined;
  state.otherEx = undefined;
  state.setAutoTopupCalls = [];
  state.setPmCalls = [];
  state.recoverCalls = [];
  state.recoverResult = null;
  state.detachCalls = [];
  state.defaultCalls = [];
  state.syncCalls = [];
  state.claimCalls = [];
  state.claimCard = null;
  state.claimAlready = false;
  state.pageCalls = [];
  state.billingConfigured = true;
  state.orderBySession = {};
  state.enforced = false;
  state.invoiceRows = [];
  state.stmtCalls = [];
  state.stmtIssued = null;
  state.stmtCharged = 2_500_000;
  state.invoiceRetrieve = [];
  state.invoiceRetrieveImpl = null;
  state.postpaid = false;
});

// ── finiteInt ─────────────────────────────────────────────────────────────

test('finiteInt: garbage falls back, out-of-range clamps, floats truncate', () => {
  expect(finiteInt('abc', { min: 1, max: 500, fallback: 50 })).toBe(50);
  expect(finiteInt('', { min: 1, max: 500, fallback: 50 })).toBe(50);
  expect(finiteInt(undefined, { min: 1, max: 500, fallback: 50 })).toBe(50);
  expect(finiteInt('NaN', { min: 1, max: 500, fallback: 7 })).toBe(7);
  expect(finiteInt('Infinity', { min: 1, max: 500, fallback: 7 })).toBe(7);
  expect(finiteInt('-1e999', { min: 1, max: 500, fallback: 7 })).toBe(7);
  expect(finiteInt('9999', { min: 1, max: 500 })).toBe(500);
  expect(finiteInt('-5', { min: 1, max: 500 })).toBe(1);
  expect(finiteInt('12.9', { min: 1, max: 500 })).toBe(12);
  expect(finiteInt('0x10', { min: 1, max: 500 })).toBe(16);
  expect(finiteInt(undefined, { min: 1, max: 500 })).toBeUndefined();
});

test('finiteInt never returns a value that can produce LIMIT NaN or an invalid Date', () => {
  for (const raw of ['abc', 'NaN', 'null', '{}', '9999999999999999', '-1', '1e400', ' ']) {
    const v = finiteInt(raw, { min: 0, max: Date.now(), fallback: undefined });
    if (v !== undefined) {
      expect(Number.isSafeInteger(v)).toBe(true);
      expect(() => new Date(v).toISOString()).not.toThrow();
    }
  }
});

// ── /ledger + /usage no longer 500 ────────────────────────────────────────

test('GET /ledger?limit=abc → 200 with the fallback limit (was 500 via LIMIT NaN)', async () => {
  const r = await get('/ledger?limit=abc');
  expect(r.status).toBe(200);
  // The default page (50) plus the one look-ahead row that answers has_more.
  expect(state.ledgerCalls[0]).toBe(51);
});

test('GET /ledger?limit=99999 clamps to 500', async () => {
  expect((await get('/ledger?limit=99999')).status).toBe(200);
  expect(state.ledgerCalls[0]).toBe(501);   // 500 + the look-ahead row
});

test('GET /usage?since_ms=9999999999999999 → 200 (was 500 via RangeError)', async () => {
  const r = await get('/usage?since_ms=9999999999999999');
  expect(r.status).toBe(200);
  const [, since] = state.usageCalls[0];
  expect(() => new Date(since).toISOString()).not.toThrow();
});

// Prod 2026-12-09: the cross-region figure is an exact month-to-date aggregate
// per period (seconds of IO for a heavy org), and it ran on the request pool
// while every other read of this route ran on the route's own client.
test('GET /usage reads the other regions\' share on the same client as the usage itself, not the request pool', async () => {
  expect((await get('/usage')).status).toBe(200);
  expect(state.usageEx).toBeDefined();
  expect(state.otherEx).toBe(state.usageEx);
});

test('GET /usage?since_ms=abc → 200, no since filter applied', async () => {
  expect((await get('/usage?since_ms=abc')).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['usage', undefined]);
});

test('GET /usage?group=sandbox&limit=abc → 200', async () => {
  expect((await get('/usage?group=sandbox&limit=abc')).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['by_sandbox', undefined, undefined]);
});

test('GET /usage?series=hour&since_ms=-5 → 200 (negative clamps to 0)', async () => {
  expect((await get('/usage?series=hour&since_ms=-5')).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['series', 0]);
});

// since_ms=1 read an org's whole usage history. Clamped silently: hourly series
// to 93 days back, everything else to 400; 0 / absent keep the default window.
const DAY = 86_400_000;
const near = (got: number, want: number) => expect(Math.abs(got - want)).toBeLessThan(5_000);

test('GET /usage?series=hour&since_ms=1 → since clamped to 93 days ago, still 200', async () => {
  const r = await get('/usage?series=hour&since_ms=1');
  expect(r.status).toBe(200);
  const [kind, since] = state.usageCalls[0];
  expect(kind).toBe('series');
  near(since, Date.now() - 93 * DAY);
});

test('GET /usage?series=day / group=sandbox / plain with an ancient since_ms → clamped to 400 days ago', async () => {
  for (const q of ['?series=day&since_ms=1', '?group=sandbox&since_ms=1000', '?since_ms=1']) {
    state.usageCalls = [];
    expect((await get(`/usage${q}`)).status).toBe(200);
    near(state.usageCalls[0][1], Date.now() - 400 * DAY);
  }
});

test('GET /usage within the window is untouched (the dashboard asks <= 30 days)', async () => {
  const thirty = Date.now() - 30 * DAY;
  expect((await get(`/usage?series=hour&since_ms=${thirty}`)).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['series', thirty]);
  state.usageCalls = [];
  const year = Date.now() - 365 * DAY;
  expect((await get(`/usage?series=day&since_ms=${year}`)).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['series', year]);
  state.usageCalls = [];
  // 100 days is inside the 400-day window for the roll-up, outside the hourly one.
  const hundred = Date.now() - 100 * DAY;
  expect((await get(`/usage?since_ms=${hundred}`)).status).toBe(200);
  expect(state.usageCalls[0]).toEqual(['usage', hundred]);
  state.usageCalls = [];
  expect((await get(`/usage?series=hour&since_ms=${hundred}`)).status).toBe(200);
  near(state.usageCalls[0][1], Date.now() - 93 * DAY);
});

// ── checkout: the money gate ──────────────────────────────────────────────

test('a pack with bonus_pct:"oops" is REFUSED with a 400 and NEVER reaches Stripe', async () => {
  state.packs = [{ id: 'bad', usd: 10, bonus_pct: 'oops' }];
  const r = await post('/checkout', { pack_id: 'bad' });
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('misconfigured');
  // The decisive assertions: no charge was created, and no quote was persisted.
  expect(state.sessionCreate).toHaveLength(0);
  expect(state.createOrderCalls).toHaveLength(0);
});

test('bonus_pct of -100 / -200 / NaN / Infinity are all REFUSED before Stripe', async () => {
  // null / undefined / '' are NOT in this list: `?? 0` and JS numeric coercion
  // make all three mean "no bonus", which is the default for every shipped pack.
  for (const bonus_pct of [-100, -200, NaN, Infinity, 'x' as any, 1e15, {} as any, [1, 2] as any]) {
    __resetBucketsForTest();
    state.sessionCreate = [];
    state.packs = [{ id: 'bad', usd: 10, bonus_pct }];
    const r = await post('/checkout', { pack_id: 'bad' });
    expect(r.status).toBe(400);
    expect(state.sessionCreate).toHaveLength(0);
  }
});

test('a pack with a non-numeric usd is REFUSED', async () => {
  for (const usd of ['10' as any, NaN, 0, -5, Infinity, null as any]) {
    __resetBucketsForTest();
    state.sessionCreate = [];
    state.packs = [{ id: 'bad', usd }];
    expect((await post('/checkout', { pack_id: 'bad' })).status).toBe(400);
    expect(state.sessionCreate).toHaveLength(0);
  }
});

test('a VALID bonus pack (credit > charge) is allowed through — bonuses are legitimate', async () => {
  state.packs = [{ id: 'pro', usd: 50, bonus_pct: 20 }];
  const r = await post('/checkout', { pack_id: 'pro' });
  expect(r.status).toBe(200);
  const order = state.createOrderCalls[0];
  expect(order.quotedChargeCents).toBe(5000);
  expect(order.quotedCreditMicros).toBe(60_000_000);      // $60 credit on a $50 charge
  expect(order.packSnapshot).toEqual({ id: 'pro', usd: 50, bonus_pct: 20 });
});

// Stripe mails receipts and invoices to the customer's email. The customer was
// made without one, so nobody ever got a receipt; an existing customer gets the
// buyer's address the next time the org pays.
test('a customer with no email gets the buyer\'s address before checkout', async () => {
  state.ledgerRows = [{ email: 'buyer@example.com', pref: 0 }];   // the billingEmail lookup
  const r = await post('/checkout', { pack_id: 'starter' });
  expect(r.status).toBe(200);
  expect(state.customerUpdates).toEqual([{ id: 'cus_1', email: 'buyer@example.com' }]);
  expect(state.executed.some((q: any) => String(q?.queryChunks?.map?.((c: any) => c?.value ?? '').join('') ?? q).includes('UPDATE billing_customers SET email'))).toBe(true);
});

test('no address found means no Stripe update, and checkout still works', async () => {
  state.ledgerRows = [];
  const r = await post('/checkout', { pack_id: 'starter' });
  expect(r.status).toBe(200);
  expect(state.customerUpdates).toEqual([]);
});

test('the quote is frozen BEFORE the Stripe session is created', async () => {
  const seq: string[] = [];
  state.createOrderImpl = async (a: any) => { seq.push('order'); return { id: 'bo_new', orgId: a.orgId, quotedChargeCents: a.quotedChargeCents, quotedCreditMicros: a.quotedCreditMicros, currency: 'usd', packId: a.packId, state: 'quoted', packSnapshot: {}, stripeSessionId: null, stripeCustomerId: null, createdBy: null, createdAt: new Date(), updatedAt: new Date() }; };
  state.sessionCreateImpl = async () => { seq.push('session'); return { id: 'cs_new', url: 'https://x' }; };
  await post('/checkout', { pack_id: 'starter' });
  expect(seq).toEqual(['order', 'session']);
});

test('the session carries order_id and NEVER asks Stripe to keep the card', async () => {
  const r = await post('/checkout', { pack_id: 'starter' });
  expect(r.status).toBe(200);
  const s = state.sessionCreate[0];
  expect(s.metadata.order_id).toBe('bo_new');
  expect(s.metadata.org_id).toBe('org_a');
  expect(s.metadata.credit_micros).toBe('10000000');       // kept for in-flight legacy sessions
  expect(s.payment_intent_data.metadata.order_id).toBe('bo_new');
  // Buying credits once must not put a card on file. A card is stored only via
  // the explicit add-card flow (mode:'setup') below.
  expect(s.payment_intent_data.setup_future_usage).toBeUndefined();
  expect(s.mode).toBe('payment');
  expect(s.line_items[0].price_data.unit_amount).toBe(1000);
  expect((await r.json() as any).order_id).toBe('bo_new');
});

test('the line-item amount ALWAYS equals the quoted charge (the webhook asserts on it)', async () => {
  state.packs = [{ id: 'odd', usd: 19.99 }];
  await post('/checkout', { pack_id: 'odd' });
  expect(state.sessionCreate[0].line_items[0].price_data.unit_amount)
    .toBe(state.createOrderCalls[0].quotedChargeCents);
});

test('the purchase line and its invoice say what was bought, for which org', async () => {
  // A receipt that reads "Platinum credits — starter ($10)" left a customer's
  // accountant asking what the charge was. The line names the product and, for
  // a pack, the credit it grants (a bonus pack grants more than it costs).
  state.packs = [{ id: 'pro', usd: 100, bonus_pct: 10 }];
  await post('/checkout', { pack_id: 'pro' });
  const s = state.sessionCreate[0];
  expect(s.line_items[0].price_data.product_data.name).toBe('Platinum compute credits (pro pack, $110 credit)');
  expect(s.invoice_creation.invoice_data.description).toMatch(/^Prepaid credit added to your organization's Platinum balance/);
  expect(s.invoice_creation.invoice_data.custom_fields).toEqual([{ name: 'Organization ID', value: 'org_a' }]);

  state.sessionCreate = [];
  await post('/checkout', { amount_usd: 25.5 });
  expect(state.sessionCreate[0].line_items[0].price_data.product_data.name).toBe('Platinum compute credits (custom amount)');
});

test('a custom amount is credited 1:1 and quoted the same way', async () => {
  const r = await post('/checkout', { amount_usd: 25.5 });
  expect(r.status).toBe(200);
  expect(state.createOrderCalls[0].quotedChargeCents).toBe(2550);
  expect(state.createOrderCalls[0].quotedCreditMicros).toBe(25_500_000);
});

test('a Stripe failure returns a GENERIC 502 with a reference — never the upstream text', async () => {
  state.sessionCreateImpl = async () => {
    throw new Error('STRIPE_SECRET_KEY is not set — required to use billing. Set it in apps/api/.env (sk_test_… in dev)');
  };
  const r = await post('/checkout', { pack_id: 'starter' });
  expect(r.status).toBe(502);
  const body: any = await r.json();
  expect(body.error).not.toContain('STRIPE_SECRET_KEY');
  expect(body.error).not.toContain('.env');
  expect(body.error).not.toContain('sk_test');
  expect(body.reference).toMatch(/^ref_/);
  expect(body.error).toContain(body.reference);
});

test('a member still cannot start a checkout', async () => {
  as(MEMBER_A);
  expect((await post('/checkout', { pack_id: 'starter' })).status).toBe(403);
  expect(state.createOrderCalls).toHaveLength(0);
});

// ── checkout-session cache: the cross-org read ────────────────────────────

test('a WARM cache does not leak another org\'s session — the probe still 404s', async () => {
  // org_a warms the cache for its own session (state 'open' + resume_url).
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://checkout.stripe.com/RESUME', metadata: { org_id: 'org_a' } });
  const own = await get('/checkout-session/cs_test_abcdefgh');
  expect(own.status).toBe(200);
  expect(((await own.json()) as any).resume_url).toContain('RESUME');

  // org_b probes the SAME id inside the 5s TTL. Under the old session-only key
  // this returned the cached body — including the live Stripe bearer link.
  as(OWNER_B);
  const probe = await get('/checkout-session/cs_test_abcdefgh');
  expect(probe.status).toBe(404);
  const body: any = await probe.json();
  expect(body.resume_url).toBeUndefined();
  expect(JSON.stringify(body)).not.toContain('RESUME');
});

test('a repeated cross-org probe is served from the negative cache, not from Stripe', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x/RESUME', metadata: { org_id: 'org_a' } });
  as(OWNER_B);
  expect((await get('/checkout-session/cs_test_probe123')).status).toBe(404);
  const after = state.retrieveCount;
  expect((await get('/checkout-session/cs_test_probe123')).status).toBe(404);
  expect(state.retrieveCount).toBe(after);           // no second upstream call
});

test('a bogus cs_ id is negative-cached so a loop cannot burn the Stripe read budget', async () => {
  state.sessionRetrieve = async () => { const e: any = new Error('No such session'); e.code = 'resource_missing'; throw e; };
  const r1 = await get('/checkout-session/cs_test_bogus001');
  expect(r1.status).toBe(404);
  const after = state.retrieveCount;
  for (let i = 0; i < 5; i++) expect((await get('/checkout-session/cs_test_bogus001')).status).toBe(404);
  expect(state.retrieveCount).toBe(after);
});

test('a session paid moments ago does not report a delayed grant, however long checkout stayed open', async () => {
  const now = Math.floor(Date.now() / 1000);
  // Opened 15 minutes ago, paid 20 seconds ago: the webhook has barely had time.
  state.sessionRetrieve = async (id: string, params?: any) => ({
    id, status: 'complete', payment_status: 'paid', created: now - 900, metadata: { org_id: 'org_a' },
    payment_intent: params?.expand?.includes('payment_intent') ? { id: 'pi_1', created: now - 20 } : 'pi_1',
  });
  const r = await get('/checkout-session/cs_test_slowpay01');
  expect(((await r.json()) as any).state).toBe('processing');
  const alerted = state.executed.some((q: any) => JSON.stringify(q?.queryChunks ?? q ?? '').includes('grant_delayed'));
  expect(alerted).toBe(false);
});

test('a session paid more than ten minutes ago with no grant still reports the delay', async () => {
  const now = Math.floor(Date.now() / 1000);
  state.sessionRetrieve = async (id: string) => ({
    id, status: 'complete', payment_status: 'paid', created: now - 1200, metadata: { org_id: 'org_a' },
    payment_intent: { id: 'pi_2', created: now - 900 },
  });
  await get('/checkout-session/cs_test_lostwebhook');
  expect(state.executed.some((q: any) => JSON.stringify(q?.queryChunks ?? q ?? '').includes('grant_delayed'))).toBe(true);
});

test('the SAME org reading its own session twice hits the cache (the collapse still works)', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x', metadata: { org_id: 'org_a' } });
  await get('/checkout-session/cs_test_mine0001');
  const after = state.retrieveCount;
  await get('/checkout-session/cs_test_mine0001');
  expect(state.retrieveCount).toBe(after);
});

test('a member does NOT get resume_url even on a cache hit', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x/SECRET', metadata: { org_id: 'org_a' } });
  await get('/checkout-session/cs_test_redact01');           // owner warms it
  as(MEMBER_A);
  const r = await get('/checkout-session/cs_test_redact01');
  expect(r.status).toBe(200);
  const body: any = await r.json();
  expect(body.state).toBe('open');
  expect(body.resume_url).toBeUndefined();
});

test('a malformed session id is rejected without any Stripe call', async () => {
  for (const id of ['nope', 'cs', 'cs_', 'pi_abcdefgh', '../etc/passwd']) {
    const r = await get(`/checkout-session/${encodeURIComponent(id)}`);
    expect([404, 400]).toContain(r.status);
  }
  expect(state.retrieveCount).toBe(0);
});

// ── /account contract ─────────────────────────────────────────────────────

test('GET /account returns the full contract the dashboard codes against', async () => {
  state.cards = [CARD];
  state.account = {
    orgId: 'org_a', balanceMicros: -2_500_000, autoTopupEnabled: true,
    autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000,
    autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: new Date('2026-07-20T00:00:00Z'),
    autoTopupSuspendedReason: 'card declined (expired_card)',
    negativeSince: new Date('2026-07-24T12:00:00Z'),
  };
  const r = await get('/account');
  expect(r.status).toBe(200);
  const b: any = await r.json();
  expect(b).toEqual({
    balance_micros: -2_500_000,
    balance_usd: -2.5,
    auto_topup: {
      enabled: true,
      threshold_usd: 10,
      // target = threshold + amount. The panel takes the target as input.
      target_usd: 60,
      amount_usd: 50,
      payment_method: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030 },
      suspended_reason: 'card declined (expired_card)',
      // Deployment-level state, so the panel never calls a dormant sweep "active".
      available: true,
      daily_cap_usd: 500,
      charged_24h_usd: 0,
      paused_until: null,
      min_usd: 5,
      max_usd: 2000,
      min_gap_usd: 10,
    },
    has_customer: true,
    has_saved_card: true,
    billing_configured: true,
    negative_since: '2026-07-24T12:00:00.000Z',
    grace_minutes: 60,
    enforced: false,
    postpaid: false,
    low_balance_warn_usd: 5,
    // Shadow by default: metered, nothing debited, no promo redemption.
    billing_live: false,
    promotions_available: false,
    // Not a personal org awaiting its trial (the mocked DB has no such row).
    trial_on_verify_usd: 0,
  });
});

// A postpaid org is debited but never refused or stopped, so the dashboard must
// show what it owes, not threaten a stop that never comes.
test('GET /account: a postpaid org is not "enforced" even where enforcement is live', async () => {
  state.account = { orgId: 'org_a', balanceMicros: -465_260_000, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null, autoTopupPaymentMethodId: null, autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: new Date('2026-10-28T12:00:00Z') };
  state.enforced = true;
  state.postpaid = true;
  const b: any = await (await get('/account')).json();
  expect(b.balance_usd).toBe(-465.26);
  expect(b.postpaid).toBe(true);
  expect(b.enforced).toBe(false);
  state.postpaid = false;
  const prepaid: any = await (await get('/account')).json();
  expect(prepaid.postpaid).toBe(false);
  expect(prepaid.enforced).toBe(true);
});

test('GET /account with no card and no auto-topup returns nulls, not undefined', async () => {
  const b: any = await (await get('/account')).json();
  expect(b.has_saved_card).toBe(false);
  expect(b.auto_topup.payment_method).toBeNull();
  expect(b.auto_topup.suspended_reason).toBeNull();
  expect(b.negative_since).toBeNull();
});

test('billing_configured reflects the Stripe key — the UI can stop offering a dead button', async () => {
  state.billingConfigured = false;
  expect(((await (await get('/account')).json()) as any).billing_configured).toBe(false);
});

test('auto_topup.payment_method is null when the selected card was DETACHED', async () => {
  state.cards = [];                                  // listPaymentMethods excludes detached
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: null, autoTopupSuspendedReason: 'saved card removed', negativeSince: null };
  const b: any = await (await get('/account')).json();
  expect(b.auto_topup.payment_method).toBeNull();
  expect(b.auto_topup.suspended_reason).toBe('saved card removed');
});

// The account view carries the balance and packs every member reads; an auto
// top-up status failure must not take it down.
test('/account still answers when the auto top-up status lookup fails', async () => {
  state.cards = [];
  state.account = { orgId: 'org_a', balanceMicros: 7_000_000, autoTopupEnabled: false, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1, autoTopupPaymentMethodId: null, autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null };
  state.statusThrows = true;
  try {
    const r = await get('/account');
    expect(r.status).toBe(200);
    const b: any = await r.json();
    expect(b.auto_topup).toBeDefined();
    expect(b.auto_topup.available).toBeUndefined();
  } finally { state.statusThrows = false; }
});

test('a member can read /account (viewing is not a capability)', async () => {
  as(MEMBER_A);
  expect((await get('/account')).status).toBe(200);
});

// ── /payment-methods ──────────────────────────────────────────────────────

test('GET /payment-methods is member-readable and never leaks the Stripe pm_ handle', async () => {
  state.cards = [CARD];
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1, autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, balanceMicros: 0, negativeSince: null };
  as(MEMBER_A);
  const r = await get('/payment-methods');
  expect(r.status).toBe(200);
  const b: any = await r.json();
  expect(b.payment_methods[0]).toEqual({
    id: 'pm_row1', brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030,
    is_default: true, created_at: expect.anything(), is_auto_topup: true,
  });
  expect(JSON.stringify(b)).not.toContain('pm_s1');
  expect(JSON.stringify(b)).not.toContain('cus_1');
});

test('GET /payment-methods paginates and reports the total', async () => {
  state.cards = Array.from({ length: 7 }, (_, i) => ({ ...CARD, id: 'pm_row' + i }));
  const r = await get('/payment-methods?limit=2&offset=4');
  const b: any = await r.json();
  expect(state.pageCalls[0]).toEqual({ limit: 2, offset: 4 });
  expect(b.payment_methods.map((k: any) => k.id)).toEqual(['pm_row4', 'pm_row5']);
  expect(b).toMatchObject({ total: 7, limit: 2, offset: 4 });
});

test('GET /payment-methods defaults to a bounded page, never the whole list', async () => {
  state.cards = Array.from({ length: 40 }, (_, i) => ({ ...CARD, id: 'pm_row' + i }));
  const b: any = await (await get('/payment-methods')).json();
  expect(b.payment_methods).toHaveLength(5);
  expect(b.total).toBe(40);
  // Garbage paging params fall back instead of reaching Postgres as NaN.
  const junk: any = await (await get('/payment-methods?limit=abc&offset=-9')).json();
  expect(junk.limit).toBe(5);
  expect(junk.offset).toBe(0);
});

test('POST /payment-methods/setup opens a mode:setup session and is owner/admin only', async () => {
  as(MEMBER_A);
  expect((await post('/payment-methods/setup', {})).status).toBe(403);
  expect(state.sessionCreate).toHaveLength(0);

  as(OWNER_A);
  const r = await post('/payment-methods/setup', {});
  expect(r.status).toBe(200);
  const s = state.sessionCreate[0];
  expect(s.mode).toBe('setup');
  expect(s.customer).toBe('cus_1');
  expect(s.payment_method_types).toEqual(['card']);
  expect(s.metadata.org_id).toBe('org_a');
  // No line items and no amount: adding a card must never charge anyone.
  expect(s.line_items).toBeUndefined();
  expect((await r.json() as any).url).toContain('checkout.stripe.com');
  // The return params must NOT be `billing`/`cs`: the purchase watcher strips
  // those on mount, which swallowed the add-card return before the dashboard
  // could claim the card or say anything to the customer.
  expect(s.success_url).toContain('card=saved');
  expect(s.success_url).toContain('card_cs={CHECKOUT_SESSION_ID}');
  expect(s.success_url).not.toContain('billing=');
  expect(s.cancel_url).not.toContain('billing=');
});

test('the return URL points at the DASHBOARD, never at the API host', async () => {
  // The dashboard proxies /v1/* server-side, so the request origin is the control
  // plane. Guessing it sent customers back to an API host that answers
  // `{"error":"no such route"}` in JSON after they pressed Save card at Stripe.
  delete process.env.PT_PUBLIC_APP_ORIGIN;
  await post('/payment-methods/setup', {}, { origin: 'https://dash.example' });
  expect(state.sessionCreate.at(-1).success_url).toStartWith('https://dash.example/dashboard');
  expect(state.sessionCreate.at(-1).cancel_url).toStartWith('https://dash.example/dashboard');

  // An origin that is NOT on the dashboard allowlist is ignored: a redirect
  // target taken from an unvetted header is an open redirect carrying a session id.
  await post('/payment-methods/setup', {}, { origin: 'https://evil.example' });
  expect(state.sessionCreate.at(-1).success_url).not.toContain('evil.example');

  // Explicit config always wins.
  process.env.PT_PUBLIC_APP_ORIGIN = 'https://platinum.example';
  await post('/payment-methods/setup', {}, { origin: 'https://dash.example' });
  expect(state.sessionCreate.at(-1).success_url).toStartWith('https://platinum.example/dashboard');
  delete process.env.PT_PUBLIC_APP_ORIGIN;
});

test('POST /payment-methods/setup 503s when Stripe is not configured', async () => {
  state.billingConfigured = false;
  const r = await post('/payment-methods/setup', {});
  expect(r.status).toBe(503);
  expect(state.sessionCreate).toHaveLength(0);
});

test('POST /payment-methods/:id/default is owner/admin only and 404s on an unknown card', async () => {
  state.cards = [CARD];
  as(MEMBER_A);
  expect((await post('/payment-methods/pm_row1/default', {})).status).toBe(403);
  expect(state.defaultCalls).toHaveLength(0);

  as(OWNER_A);
  expect((await post('/payment-methods/pm_nope/default', {})).status).toBe(404);
  const r = await post('/payment-methods/pm_row1/default', {});
  expect(r.status).toBe(200);
  expect(state.defaultCalls.at(-1)).toEqual(['org_a', 'pm_row1']);
  const b: any = await r.json();
  expect(b.payment_method.is_default).toBe(true);
  expect(JSON.stringify(b)).not.toContain('pm_s1');       // still no Stripe handle
});

test('POST /payment-methods/claim says when the card was ALREADY on file', async () => {
  state.claimCard = CARD;
  state.claimAlready = true;
  state.sessionRetrieve = async (id: string) => ({ id, mode: 'setup', status: 'complete', metadata: { org_id: 'org_a' } });
  const r = await post('/payment-methods/claim', { session_id: 'cs_test_abcdefgh' });
  expect(r.status).toBe(200);
  const b: any = await r.json();
  expect(b.already_on_file).toBe(true);
  expect(b.payment_method.id).toBe('pm_row1');
  expect(JSON.stringify(b)).not.toContain('pm_s1');
});

test('POST /payment-methods/claim REFUSES a session belonging to another org', async () => {
  // Claiming a foreign session would attach THEIR card to THIS org.
  state.claimCard = CARD;
  state.sessionRetrieve = async (id: string) => ({ id, mode: 'setup', status: 'complete', metadata: { org_id: 'org_b' } });
  const r = await post('/payment-methods/claim', { session_id: 'cs_test_abcdefgh' });
  expect(r.status).toBe(404);
  expect(state.claimCalls).toHaveLength(0);
});

test('POST /payment-methods/claim rejects a non-setup session and a malformed id', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, mode: 'payment', status: 'complete', metadata: { org_id: 'org_a' } });
  expect((await post('/payment-methods/claim', { session_id: 'cs_test_abcdefgh' })).status).toBe(400);
  // A junk id must not cost an upstream call at all.
  const before = state.retrieveCount;
  expect((await post('/payment-methods/claim', { session_id: 'not-a-session' })).status).toBe(400);
  expect(state.retrieveCount).toBe(before);
});

test('POST /payment-methods/claim is owner/admin only', async () => {
  as(MEMBER_A);
  expect((await post('/payment-methods/claim', { session_id: 'cs_test_abcdefgh' })).status).toBe(403);
  expect(state.claimCalls).toHaveLength(0);
});

test('POST /payment-methods/sync is owner/admin only and reports what it collapsed', async () => {
  state.cards = [CARD];
  as(MEMBER_A);
  expect((await post('/payment-methods/sync', {})).status).toBe(403);
  expect(state.syncCalls).toHaveLength(0);

  as(OWNER_A);
  const r = await post('/payment-methods/sync', {});
  expect(r.status).toBe(200);
  expect(state.syncCalls).toEqual([['org_a', 'cus_1']]);
  const b: any = await r.json();
  expect(b.duplicates_removed).toBe(2);
  expect(b.payment_methods[0].id).toBe('pm_row1');
});

test('DELETE /payment-methods/:id is owner/admin only', async () => {
  state.cards = [CARD];
  as(MEMBER_A);
  expect((await del('/payment-methods/pm_row1')).status).toBe(403);
  expect(state.detachCalls).toHaveLength(0);
});

test('DELETE reports that auto top-up was turned off, so the UI can explain it', async () => {
  state.cards = [CARD];
  const r = await del('/payment-methods/pm_row1');
  expect(r.status).toBe(200);
  const b: any = await r.json();
  expect(b.deleted).toBe(true);
  expect(b.auto_topup_disabled).toBe(true);
  expect(b.reason).toContain('auto top-up was turned off');
});

test('DELETE of an unknown or foreign card 404s', async () => {
  state.cards = [];
  expect((await del('/payment-methods/pm_nope')).status).toBe(404);
  state.cards = [{ ...CARD, detachedAt: new Date() }];
  expect((await del('/payment-methods/pm_row1')).status).toBe(404);
});

// ── /auto-topup validation ────────────────────────────────────────────────

test('{enabled:false} alone PRESERVES the stored threshold and amount (it used to wipe them)', async () => {
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: true, autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null };
  const r = await post('/auto-topup', { enabled: false });
  expect(r.status).toBe(200);
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', false, 10_000_000, 50_000_000]);
});

test('explicit null CLEARS a value (undefined vs null, as PUT /limits already does)', async () => {
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000, autoTopupPaymentMethodId: null, autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null };
  await post('/auto-topup', { enabled: false, threshold_usd: null });
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', false, null, 50_000_000]);
});

test('enabling WITHOUT a saved card → 409 with an actionable message', async () => {
  state.cards = [];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 50 });
  expect(r.status).toBe(409);
  const b: any = await r.json();
  expect(b.code).toBe('conflict');
  // Names the surface that actually adds one now — buying credits no longer does.
  expect(b.error).toContain('add a card under Payment methods');
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('enabling without BOTH threshold and amount → 400', async () => {
  state.cards = [CARD];
  expect((await post('/auto-topup', { enabled: true })).status).toBe(400);
  expect((await post('/auto-topup', { enabled: true, threshold_usd: 10 })).status).toBe(400);
  expect((await post('/auto-topup', { enabled: true, amount_usd: 50 })).status).toBe(400);
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

// ── target-based auto top-up ───────────────────────────────────────────────
// The customer states an absolute balance to restore ("bring me back to $Y"),
// not an amount to add. Storage is unchanged: amount = target - threshold, so the
// engine's top-up-to-target arithmetic is untouched.

test('target_usd stores the DERIVED amount, so the engine restores exactly that balance', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 10, target_usd: 60 });
  expect(r.status).toBe(200);
  // amount = 60 - 10 = 50
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', true, 10_000_000, 50_000_000]);
  const b: any = await r.json();
  expect(b.auto_topup.target_usd).toBe(60);
});

test('the response echoes the absolute target the customer typed', async () => {
  state.cards = [CARD];
  const b: any = await (await post('/auto-topup', { enabled: true, threshold_usd: 25, target_usd: 100 })).json();
  expect(b.auto_topup.threshold_usd).toBe(25);
  expect(b.auto_topup.target_usd).toBe(100);
  expect(b.auto_topup.amount_usd).toBe(75);       // the derived delta we charge
  expect(b.auto_topup.min_gap_usd).toBe(10);
});

test('a target that does not clear the threshold by min_gap is REJECTED', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 10, target_usd: 15 });
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('at least $10 above the threshold');
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('a target BELOW the threshold is REJECTED rather than stored as a negative amount', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 50, target_usd: 20 });
  expect(r.status).toBe(400);
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('threshold 0 AND target 0 DISABLES and clears, whatever enabled says', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 0, target_usd: 0 });
  expect(r.status).toBe(200);
  // disabled, both values cleared — not a validation failure
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', false, null, null]);
  const b: any = await r.json();
  expect(b.auto_topup.enabled).toBe(false);
  expect(b.auto_topup.threshold_usd).toBeNull();
  expect(b.auto_topup.target_usd).toBeNull();
});

test('target_usd without a threshold is REJECTED (nothing to measure the gap against)', async () => {
  state.cards = [CARD];
  state.account = { ...state.account, autoTopupThresholdMicros: null };
  const r = await post('/auto-topup', { enabled: true, target_usd: 60 });
  expect(r.status).toBe(400);
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('the legacy amount_usd delta still works, so older clients keep functioning', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 50 });
  expect(r.status).toBe(200);
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', true, 10_000_000, 50_000_000]);
});

test('threshold_usd of 0 is REJECTED (it would only fire after the gate already blocked work)', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 0, amount_usd: 50 });
  expect(r.status).toBe(400);
  expect(((await r.json()) as any).error).toContain('greater than 0');
});

test('a top-up outside the configured [min,max] is REJECTED', async () => {
  state.cards = [CARD];
  // A $1 top-up now trips the GAP rule first: the target must clear the threshold
  // by min_gap_usd (10), which sits above the range floor (5), so no amount can
  // fail the range low end without failing the gap first.
  const low = await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 1 });
  expect(low.status).toBe(400);
  expect(((await low.json()) as any).error).toContain('at least $10 above the threshold');
  const high = await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 5000 });
  expect(high.status).toBe(400);
  expect(((await high.json()) as any).error).toContain('outside the allowed');
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('a valid enable stores the settings, points at the default card, and echoes the state', async () => {
  state.cards = [CARD];
  const r = await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 50 });
  expect(r.status).toBe(200);
  expect(state.setAutoTopupCalls[0]).toEqual(['org_a', true, 10_000_000, 50_000_000]);
  expect(state.setPmCalls).toEqual([['org_a', 'pm_row1']]);
  const b: any = await r.json();
  expect(b.ok).toBe(true);
  expect(b.auto_topup.min_usd).toBe(5);
  expect(b.auto_topup.max_usd).toBe(2000);
});

test('an explicit enable on a SUSPENDED account clears the breaker and frees the stuck attempt', async () => {
  state.cards = [CARD];
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: new Date(), autoTopupSuspendedReason: 'authentication required', negativeSince: null };
  const r = await post('/auto-topup', { enabled: true });
  expect(r.status).toBe(200);
  expect(state.recoverCalls).toEqual(['org_a']);
});

test('a hold that lands after the route read the account is refused, not reported as re-armed', async () => {
  state.cards = [CARD];
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: new Date(), autoTopupSuspendedReason: 'card declined', negativeSince: null };
  state.recoverResult = { cleared: false, canceled: 0, reason: 'hold' };
  const r = await post('/auto-topup', { enabled: true });
  expect(r.status).toBe(409);
  expect(((await r.json()) as any).code).toBe('auto_topup_on_hold');
});

test('a stuck charge Stripe would not cancel keeps the breaker tripped and says so', async () => {
  state.cards = [CARD];
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: new Date(), autoTopupSuspendedReason: 'authentication required', negativeSince: null };
  state.recoverResult = { cleared: false, canceled: 0, reason: 'stripe_unresolved' };
  const r = await post('/auto-topup', { enabled: true });
  expect(r.status).toBe(502);
});

test('disabling does NOT clear a suspension (only an explicit enable is the customer saying "fixed")', async () => {
  state.cards = [CARD];
  state.account = { orgId: 'org_a', balanceMicros: 0, autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1, autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: new Date(), autoTopupSuspendedReason: 'card declined', negativeSince: null };
  await post('/auto-topup', { enabled: false });
  expect(state.recoverCalls).toHaveLength(0);
});

test('a member still cannot change auto top-up', async () => {
  as(MEMBER_A);
  expect((await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 50 })).status).toBe(403);
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('a negative or absurd threshold/amount is rejected by the schema, not stored', async () => {
  state.cards = [CARD];
  expect((await post('/auto-topup', { enabled: true, threshold_usd: -5, amount_usd: 50 })).status).toBe(400);
  expect((await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: -50 })).status).toBe(400);
  expect((await post('/auto-topup', { enabled: true, threshold_usd: 10, amount_usd: 1e12 })).status).toBe(400);
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('the per-org checkout throttle still bites after the burst (it was NOT removed)', async () => {
  state.packs = [{ id: 'starter', usd: 10 }];
  const codes: number[] = [];
  for (let i = 0; i < 7; i++) codes.push((await post('/checkout', { pack_id: 'starter' })).status);
  expect(codes.filter((s) => s === 200).length).toBeLessThanOrEqual(5);
  expect(codes).toContain(429);
});

// ── fail-closed ownership on the session probe ────────────────────────────

test('a session with NO org_id metadata is NOT readable by an arbitrary org (fail-closed)', async () => {
  // Sessions created by hand in the Stripe dashboard, or by another integration on
  // the same account, carry no org_id. The old check only rejected a MISMATCH, so
  // those were readable — including resume_url — by every org on the platform.
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x/ORPHAN', metadata: {} });
  const r = await get('/checkout-session/cs_test_orphan01');
  expect(r.status).toBe(404);
  expect(JSON.stringify(await r.json())).not.toContain('ORPHAN');
});

test('...but it IS readable when a billing_orders row proves this org owns it', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x/MINE', metadata: {} });
  state.orderBySession = { cs_test_owned001: { id: 'bo_1', orgId: 'org_a' } };
  const r = await get('/checkout-session/cs_test_owned001');
  expect(r.status).toBe(200);
  expect(((await r.json()) as any).resume_url).toContain('MINE');
});

test('an order owned by ANOTHER org does not unlock the session either', async () => {
  state.sessionRetrieve = async (id: string) => ({ id, status: 'open', url: 'https://x/THEIRS', metadata: {} });
  state.orderBySession = { cs_test_other001: { id: 'bo_2', orgId: 'org_b' } };
  const r = await get('/checkout-session/cs_test_other001');
  expect(r.status).toBe(404);
});

// ── invoice PDF: always a fresh link, never another org's ──────────────────

const INV_A = { id: 'in_a1', org_id: 'org_a', number: 'PT-0001', status: 'paid', amount_due_cents: 5000, amount_paid_cents: 5000,
  currency: 'usd', hosted_url: 'https://invoice.stripe.com/i/stale', pdf_url: 'https://pay.stripe.com/invoice/stale/pdf',
  source: 'purchase', order_id: null, topup_attempt_id: null, payment_intent_id: 'pi_1', issued_at: null, due_at: null, paid_at: null };

test('the PDF link redirects to the link Stripe gives NOW, not the stale stored one', async () => {
  // Prod 2026-12: a six-week-old stored invoice_pdf served Stripe's hosted-page
  // HTML (745 bytes) instead of the PDF; a fresh retrieve gave a working link.
  state.invoiceRows = [INV_A];
  const r = await get('/invoices/in_a1/pdf');
  expect(r.status).toBe(302);
  expect(r.headers.get('location')).toBe('https://pay.stripe.com/invoice/fresh/pdf');
  expect(state.invoiceRetrieve).toEqual(['in_a1']);
});

test('another org cannot pull an invoice through the PDF route, and Stripe is never asked', async () => {
  state.invoiceRows = [INV_A];
  as(OWNER_B);
  const r = await get('/invoices/in_a1/pdf');
  expect(r.status).toBe(404);
  expect(state.invoiceRetrieve).toEqual([]);
});

test('a member cannot download the org\'s invoices', async () => {
  state.invoiceRows = [INV_A];
  as(MEMBER_A);
  expect((await get('/invoices/in_a1/pdf')).status).toBe(403);
  expect(state.invoiceRetrieve).toEqual([]);
});

test('a malformed id is a 404 before any lookup', async () => {
  const r = await get('/invoices/x%27%20or%201=1/pdf');
  expect(r.status).toBe(404);
  expect(state.invoiceRetrieve).toEqual([]);
});

test('a Stripe outage is a 502, not a redirect to the stale link', async () => {
  state.invoiceRows = [INV_A];
  state.invoiceRetrieveImpl = async () => { throw new Error('stripe down'); };
  const r = await get('/invoices/in_a1/pdf');
  expect(r.status).toBe(502);
  expect(r.headers.get('location')).toBeNull();
});

test('an invoice with no PDF yet falls back to its hosted page', async () => {
  state.invoiceRows = [INV_A];
  state.invoiceRetrieveImpl = async (id: string) => ({ id, status: 'open', invoice_pdf: null, hosted_invoice_url: 'https://invoice.stripe.com/i/fresh', metadata: {} });
  const r = await get('/invoices/in_a1/pdf');
  expect(r.status).toBe(302);
  expect(r.headers.get('location')).toBe('https://invoice.stripe.com/i/fresh');
});

// ── usage statement: what the credit paid for, one month ──────────────────

test('the usage statement reads this org\'s month, live, as lines that total $0', async () => {
  const r = await get('/usage-statement?month=2026-11');
  expect(r.status).toBe(200);
  const b = await r.json() as any;
  expect(b).toMatchObject({ month: '2026-11', complete: true, usage_usd: 2.5, invoice_id: null });
  expect(b.lines.map((l: any) => l.amount_cents)).toEqual([200, 50, -250]);
  expect(b.lines[0]).toEqual({ description: 'Compute: 10 vCPU-hours', amount_cents: 200, amount_usd: 2 });
  expect(state.stmtCalls).toEqual([['org_a', Date.UTC(2026, 10, 1), true]]);
  // Internal region names never reach a customer.
  expect(JSON.stringify(b)).not.toContain('regions');
});

test('a month metered but not charged in full shows its usage without the balance line, and is not complete', async () => {
  // Before billing was enforced: metered $2.50, charged $0.40.
  state.stmtCharged = 400_000;
  const b = await (await get('/usage-statement?month=2026-11')).json() as any;
  expect(b).toMatchObject({ month: '2026-11', complete: false, usage_usd: 2.5, charged_usd: 0.4 });
  expect(b.lines.map((l: any) => l.description)).toEqual(['Compute: 10 vCPU-hours', 'Memory: 40 GiB-hours']);
  state.stmtCharged = 2_500_000;
  const full = await (await get('/usage-statement?month=2026-11')).json() as any;
  expect(full).toMatchObject({ complete: true, charged_usd: 2.5 });
  expect(full.lines.at(-1).description).toBe('Charged to your Platinum credit balance');
});

test('a month still running keeps its balance line though the ledger trails the live usage', async () => {
  // Debits settle after the usage is read live: mid-month the ledger is behind
  // by design. The lines still total $0, and the month is not complete.
  state.stmtCharged = 400_000;
  const b = await (await get('/usage-statement')).json() as any;
  expect(b).toMatchObject({ complete: false, usage_usd: 2.5, charged_usd: 0.4 });
  expect(b.lines.map((l: any) => l.amount_cents)).toEqual([200, 50, -250]);
});

test('the usage statement names the Stripe statement once one was raised', async () => {
  state.stmtIssued = { invoice_id: 'in_usage_1', number: 'USG-0001' };
  const b = await (await get('/usage-statement?month=2026-11')).json() as any;
  expect(b.invoice_id).toBe('in_usage_1');
  expect(b.invoice_number).toBe('USG-0001');
});

test('the usage statement: members are refused, and only real, recent, non-future months are read', async () => {
  as(MEMBER_A);
  expect((await get('/usage-statement?month=2026-11')).status).toBe(403);
  as(OWNER_A);
  const d = new Date();
  const ym = (y: number, m: number) => new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
  expect((await get(`/usage-statement?month=${ym(d.getUTCFullYear(), d.getUTCMonth() + 1)}`)).status).toBe(400);
  expect((await get(`/usage-statement?month=${ym(d.getUTCFullYear(), d.getUTCMonth() - 13)}`)).status).toBe(400);
  for (const m of ['2026-13', 'nope', '2026-1']) expect((await get(`/usage-statement?month=${m}`)).status).toBe(400);
  expect(state.stmtCalls).toEqual([]);
  // No month = this month, and a month still running is never complete.
  const cur = await get('/usage-statement');
  expect(cur.status).toBe(200);
  expect((await cur.json() as any).complete).toBe(false);
  expect(state.stmtCalls[0][1]).toBe(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
});
