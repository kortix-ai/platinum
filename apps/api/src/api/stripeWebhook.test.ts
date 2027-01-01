// Stripe webhook — the money-safety properties.
//
// What is actually asserted here, and why each one is a real failure mode:
//   • the quote is authoritative: the grant is order.quotedCreditMicros, never
//     session.metadata.credit_micros, so an admin editing bonus_pct mid-flight
//     cannot change what an already-charged customer receives;
//   • an amount/currency/org mismatch does NOT grant, audits, and still 200s
//     (a retry cannot fix a mismatch, and 5xx-ing forever hides it);
//   • the legacy metadata path survives, but only through a safe-integer gate —
//     'NaN' and '1e19' used to slip past `parseInt` + `> 0`;
//   • an oversize body is 413'd WITHOUT being buffered and WITHOUT verification;
//   • a refund that arrives before its purchase grant THROWS (5xx → Stripe
//     retries) rather than acking the clawback into oblivion;
//   • off-session top-ups arrive as PaymentIntent events, which the checkout
//     grant path structurally cannot see.
//
// Mocking note: mock.module is process-global in bun. Run PER FILE:
//   bun test src/api/stripeWebhook.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

const state: any = {
  verifyThrows: null as null | Error,
  verifiedPayload: null as any,
  event: null as any,
  adjustCalls: [] as any[],
  adjustImpl: (async () => ({ applied: true, balanceMicros: 10_000_000, ledgerId: 'cl_1' })) as (a: any) => Promise<any>,
  queries: [] as { sql: string; params: any[] }[],
  order: null as any,
  markCalls: [] as any[],
  alerts: [] as any[],
  captureCalls: [] as any[],
  setupCaptureCalls: [] as any[],
  topupSucceeded: [] as any[],
  topupFailed: [] as any[],
  // Does this PaymentIntent belong to a top-up? Default false — a purchase's PI.
  isTopupPi: ((pi: any) => !!pi?.metadata?.topup_attempt_id) as (pi: any) => boolean,
  invoiceUpserts: [] as any[],
  invoiceRetrieve: (async (id: string) => ({ id, status: 'paid', amount_paid: 5000 })) as (id: string) => Promise<any>,
  refundCalls: [] as any[],
  refundImpl: (async () => {}) as (e: any) => Promise<void>,
  disputeCalls: [] as any[],
  // The ledger's uniqueness keys are enforcing unless a test says otherwise.
  // The handler refuses money events when they are not — see the 503 tests.
  dedupReady: true,
};

mock.module('../stripe', () => ({
  getStripe: () => ({
    // The one upstream read the handler makes: resolving a completed session's
    // invoice into the object we mirror. state.invoiceRetrieve can throw, which
    // is how "paperwork must not break a settled grant" is asserted.
    invoices: {
      retrieve: async (id: string) => state.invoiceRetrieve(id),
    },
    webhooks: {
      constructEventAsync: async (payload: any, _sig: string, _secret: string) => {
        state.verifiedPayload = payload;
        if (state.verifyThrows) throw state.verifyThrows;
        return state.event;
      },
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
}));

mock.module('../db/client', () => ({
  db: {
    execute: async (q: any) => { state.queries.push(rendered(q)); return []; },
    transaction: async (fn: any) => fn({ execute: async (q: any) => { state.queries.push(rendered(q)); return []; } }),
  },
}));

// stripeWebhook fires the tier evaluator after a grant; stub it so the real engine
// (which imports addCredits from the mocked ../credits below) isn't loaded here.
mock.module('../tierUpgrade', () => ({
  maybeEvaluateOrg: async () => {},
}));

// The replay guard reads pg_index; the db mock above answers every query with
// [], which would read as "no keys at all". Drive it explicitly instead so the
// money-safety tests below run against an enforcing ledger, and the two 503
// tests can turn it off.
mock.module('../billingGuard', () => ({
  ledgerDedupReady: async () => state.dedupReady,
  ledgerGuardReport: () => (state.dedupReady ? { guards: [], breached: [], degraded: [], ok: true } : null),
}));

mock.module('../credits', () => ({
  applyCreditAdjustment: async (a: any) => { state.adjustCalls.push(a); return state.adjustImpl(a); },
}));

mock.module('../billingOrders', () => ({
  getOrderBySession: async (id: string) => (state.order?.stripeSessionId === id ? state.order : null),
  getOrderById: async (id: string) => (state.order?.id === id ? state.order : null),
  markOrderState: async (id: string, s: string) => { state.markCalls.push([id, s]); return true; },
  billingAudit: async (row: any) => { state.queries.push({ sql: `AUDIT ${row.action}`, params: [row.orgId, row.resourceId, row.status ?? 'ok'] }); },
}));

// The operator alert. SNAPSHOT the real module first (a factory reading back
// through the mocked namespace would recurse into itself).
const realObs = { ...(await import('../observability')) };
mock.module('../observability', () => ({
  ...realObs,
  captureMessage: (msg: string, level: string, ctx: any) => { state.alerts.push({ msg, level, ...ctx }); },
}));

mock.module('../paymentMethods', () => ({
  captureCardFromCheckoutSession: async (s: any) => { state.captureCalls.push(s?.id); return null; },
  captureCardFromSetupSession: async (s: any) => { state.setupCaptureCalls.push(s?.id); return null; },
}));

mock.module('../autoTopup', () => ({
  // Both reconcilers decide for THEMSELVES whether a PaymentIntent belongs to a
  // top-up (metadata, else the attempt row's stripe_payment_intent_id — an
  // invoice-charged top-up has no metadata on its PI). The mock mirrors that: a
  // PI the org has no attempt for is a no-op, exactly like the real function.
  reconcileTopupSucceeded: async (pi: any, ev: string) => { if (state.isTopupPi(pi)) state.topupSucceeded.push([pi?.id, ev]); },
  reconcileTopupFailed: async (pi: any, ev: string) => { if (state.isTopupPi(pi)) state.topupFailed.push([pi?.id, ev]); },
  // The webhook asks whether a failed PaymentIntent belongs to a top-up before
  // auditing it as a failed purchase. Driven per test via state.isTopupPi.
  isTopupPaymentIntent: async (pi: any) => state.isTopupPi(pi),
}));

mock.module('../billingInvoices', () => ({
  upsertInvoice: async (inv: any, hint: any) => { state.invoiceUpserts.push([inv?.id, hint?.source ?? null]); return 'org_a'; },
}));

mock.module('../refunds', () => ({
  handleRefund: async (e: any) => { state.refundCalls.push(e.id); await state.refundImpl(e); },
  handleDisputeCreated: async (e: any) => { state.disputeCalls.push(['created', e.id]); },
  handleDisputeFundsWithdrawn: async (e: any) => { state.disputeCalls.push(['withdrawn', e.id]); },
  handleDisputeFundsReinstated: async (e: any) => { state.disputeCalls.push(['reinstated', e.id]); },
  handleDisputeClosed: async (e: any) => { state.disputeCalls.push(['closed', e.id]); },
}));

const { stripeWebhookHandler, MAX_WEBHOOK_BYTES } = await import('./stripeWebhook');

function makeApp() {
  const app = new Hono();
  // Mirror server.ts's onError so a thrown handler renders as 500.
  app.onError((err: any, c: any) => c.json({ error: String(err?.message ?? err).slice(0, 500), code: 'internal' }, 500));
  app.post('/webhooks/stripe', (c) => stripeWebhookHandler(c));
  return app;
}

async function post(app: Hono, body: any, headers: Record<string, string> = {}): Promise<Response> {
  return app.fetch(new Request('http://x/webhooks/stripe', {
    method: 'POST', body,
    headers: { 'stripe-signature': 't=1,v1=deadbeef', ...headers },
  }));
}

const auditActions = () => state.queries.filter((q: any) => q.sql.startsWith('AUDIT ')).map((q: any) => q.sql.slice(6));

beforeEach(() => {
  state.verifyThrows = null;
  state.verifiedPayload = null;
  state.event = null;
  state.adjustCalls = [];
  state.adjustImpl = async () => ({ applied: true, balanceMicros: 10_000_000, ledgerId: 'cl_1' });
  state.queries = [];
  state.order = null;
  state.markCalls = [];
  state.alerts = [];
  state.captureCalls = [];
  state.setupCaptureCalls = [];
  state.topupSucceeded = [];
  state.topupFailed = [];
  state.isTopupPi = (pi: any) => !!pi?.metadata?.topup_attempt_id;
  state.invoiceUpserts = [];
  state.invoiceRetrieve = async (id: string) => ({ id, status: 'paid', amount_paid: 5000 });
  state.refundCalls = [];
  state.refundImpl = async () => {};
  state.disputeCalls = [];
});

const ORDER = {
  id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1', stripeCustomerId: 'cus_1',
  packId: 'pro', quotedChargeCents: 5000, quotedCreditMicros: 60_000_000,   // $50 charge, $60 credit
  currency: 'usd', packSnapshot: { id: 'pro', usd: 50, bonus_pct: 20 }, state: 'quoted',
  createdBy: 'u_1', createdAt: new Date(), updatedAt: new Date(),
};

const sessionEvent = (over: any = {}, evtId = 'evt_1') => ({
  id: evtId,
  type: 'checkout.session.completed',
  data: {
    object: {
      id: 'cs_1', mode: 'payment', payment_status: 'paid',
      amount_total: 5000, currency: 'usd',
      metadata: { org_id: 'org_a', pack_id: 'pro', order_id: 'bo_1', credit_micros: '60000000' },
      payment_intent: 'pi_1',
      ...over,
    },
  },
});

// ── add-card sessions (mode:'setup') ──────────────────────────────────────

test('a mode:setup session records the card and grants NOTHING', async () => {
  // No money moved, so a grant here would be credit out of thin air. The card
  // capture is the entire job.
  state.order = ORDER;
  state.event = sessionEvent({ mode: 'setup', payment_status: 'unpaid', payment_intent: null, setup_intent: 'si_1' }, 'evt_setup');
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.setupCaptureCalls).toEqual(['cs_1']);
  expect(state.captureCalls).toHaveLength(0);
  expect(state.adjustCalls).toHaveLength(0);
});

test('an UNPAID payment session is still a no-op (only setup mode skips the paid check)', async () => {
  state.order = ORDER;
  state.event = sessionEvent({ payment_status: 'unpaid' }, 'evt_unpaid_setupguard');
  expect((await post(makeApp(), '{}')).status).toBe(200);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.setupCaptureCalls).toHaveLength(0);
  expect(state.captureCalls).toHaveLength(0);
});

// ── signature gate ────────────────────────────────────────────────────────

test('missing stripe-signature → 400, no work done', async () => {
  const r = await makeApp().fetch(new Request('http://x/webhooks/stripe', { method: 'POST', body: '{}' }));
  expect(r.status).toBe(400);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.queries).toHaveLength(0);
});

test('bad signature → 400, no work done', async () => {
  state.verifyThrows = new Error('No signatures found matching the expected signature');
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(400);
  expect(state.adjustCalls).toHaveLength(0);
});

// ── bounded body ──────────────────────────────────────────────────────────

test('oversize body → 413 BEFORE signature verification, and is never handed to Stripe', async () => {
  const big = 'x'.repeat(MAX_WEBHOOK_BYTES + 1024);
  const r = await post(makeApp(), big);
  expect(r.status).toBe(413);
  expect(((await r.json()) as any).code).toBe('payload_too_large');
  // The decisive assertion: verification never ran, so nothing buffered the body
  // into Stripe's verifier either.
  expect(state.verifiedPayload).toBeNull();
  expect(state.adjustCalls).toHaveLength(0);
});

test('a LYING content-length cannot get an oversize body through — the stream cap is unconditional', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  const big = 'x'.repeat(MAX_WEBHOOK_BYTES + 1);
  // Claim a tiny body. Hono/Bun will not trust our header for the actual stream,
  // and the streaming counter is what refuses it.
  const r = await post(makeApp(), big, { 'content-length': '12' });
  expect(r.status).toBe(413);
  expect(state.verifiedPayload).toBeNull();
});

test('an honest oversize content-length is refused on the fast path', async () => {
  const r = await post(makeApp(), 'small', { 'content-length': String(MAX_WEBHOOK_BYTES + 1) });
  expect(r.status).toBe(413);
  expect(state.verifiedPayload).toBeNull();
});

test('a body exactly AT the cap is accepted (off-by-one guard)', async () => {
  state.event = { id: 'evt_ok', type: 'customer.updated', data: { object: {} } };
  const r = await post(makeApp(), 'x'.repeat(MAX_WEBHOOK_BYTES));
  expect(r.status).toBe(200);
  expect(state.verifiedPayload).not.toBeNull();
});

test('the payload handed to Stripe is the EXACT bytes, multi-byte UTF-8 intact', async () => {
  state.event = { id: 'evt_u', type: 'customer.updated', data: { object: {} } };
  const body = JSON.stringify({ note: 'naïve — 日本語 — 🎉' });
  await post(makeApp(), body);
  expect(Buffer.isBuffer(state.verifiedPayload)).toBe(true);
  expect(state.verifiedPayload.toString('utf8')).toBe(body);
  expect(state.verifiedPayload.byteLength).toBe(Buffer.byteLength(body, 'utf8'));
});

// ── grant against the frozen quote ────────────────────────────────────────

test('grants EXACTLY order.quotedCreditMicros (a bonus pack: $50 charged, $60 credited)', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(1);
  const a = state.adjustCalls[0];
  expect(a.orgId).toBe('org_a');
  expect(a.amountMicros).toBe(60_000_000);           // the QUOTE, not the charge
  expect(a.type).toBe('purchase');
  expect(a.idempotencyKey).toBe('purchase:checkout:cs_1');
  expect(a.stripeEventId).toBe('evt_1');             // legacy dedup domain too
  // The PAYMENT INTENT, not the session. A refund names the PI and nothing else,
  // so a grant filed under cs_… is invisible to the clawback path — which is
  // exactly how a refunded customer used to keep every purchased credit.
  expect(a.externalRef).toBe('pi_1');
  expect(a.metadata.checkout_session).toBe('cs_1');  // still recorded, just not the key
  expect(a.metadata.payment_intent).toBe('pi_1');
  expect(a.metadata.order_id).toBe('bo_1');
});

test('a session with no resolvable PaymentIntent still grants, filed under the session id', async () => {
  // Fallback only. The refund path resolves session-shaped refs too, so a grant
  // still reconciles; refusing to grant here would mean a collected payment with
  // an empty wallet.
  state.event = sessionEvent({ payment_intent: null }, 'evt_nopi');
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].externalRef).toBe('cs_1');
  expect(state.adjustCalls[0].amountMicros).toBe(60_000_000);
});

test('session metadata is IGNORED when an order exists — tampered credit_micros cannot inflate the grant', async () => {
  state.event = sessionEvent({ metadata: { org_id: 'org_a', order_id: 'bo_1', credit_micros: '999999999999' } });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls[0].amountMicros).toBe(60_000_000);
});

test('order is marked paid then granted', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.markCalls).toEqual([['bo_1', 'paid'], ['bo_1', 'granted']]);
});

test('the order is found by metadata.order_id when the session binding lost the race', async () => {
  state.event = sessionEvent({ id: 'cs_unbound' });
  state.order = { ...ORDER, stripeSessionId: null };      // attachSession never landed
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(60_000_000);
});

// ── mismatch: do not grant ────────────────────────────────────────────────

test('amount_total ≠ quoted charge → NO grant, audit row, 200', async () => {
  state.event = sessionEvent({ amount_total: 100 });       // Stripe collected $1, quote said $50
  state.order = ORDER;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.order_mismatch');
  // The refused order is HELD, not left quoted: a later refund of this payment
  // sees no grant owed instead of retrying for Stripe's 72h. And not canceled:
  // the customer was charged, so an operator is paged to make them whole.
  expect(state.markCalls).toEqual([['bo_1', 'held']]);
  expect(state.alerts.map((a: any) => a.alertKey)).toEqual(['billing.order_held']);
  expect(state.alerts[0]).toMatchObject({ level: 'error', orderId: 'bo_1', cause: 'order_mismatch' });
});

test('currency mismatch → NO grant, audit row', async () => {
  state.event = sessionEvent({ currency: 'eur' });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.order_mismatch');
});

test('session org ≠ order org → NO grant (cross-tenant grant refused)', async () => {
  state.event = sessionEvent({ metadata: { org_id: 'org_evil', order_id: 'bo_1' } });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.order_mismatch');
});

test('amount_total as a numeric string still matches (Stripe sends numbers, be liberal)', async () => {
  state.event = sessionEvent({ amount_total: '5000' as any });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
});

test('a missing amount_total does NOT grant', async () => {
  state.event = sessionEvent({ amount_total: undefined });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.order_mismatch');
});

// ── redelivery / idempotency ──────────────────────────────────────────────

test('a redelivered event does not double-grant (same key both times, second applied:false)', async () => {
  state.event = sessionEvent({}, 'evt_dup');
  state.order = ORDER;
  let n = 0;
  state.adjustImpl = async () => { n++; return { applied: n === 1, balanceMicros: 60_000_000, ledgerId: n === 1 ? 'cl_1' : null }; };
  const app = makeApp();
  expect((await post(app, '{}')).status).toBe(200);
  expect((await post(app, '{}')).status).toBe(200);
  expect(state.adjustCalls).toHaveLength(2);
  expect(state.adjustCalls[0].idempotencyKey).toBe('purchase:checkout:cs_1');
  expect(state.adjustCalls[1].idempotencyKey).toBe('purchase:checkout:cs_1');   // same business key → ledger dedups
});

test('NO pre-INSERT into stripe_webhook_events (regression guard)', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.queries.some((q: any) => q.sql.includes('stripe_webhook_events'))).toBe(false);
});

// ── legacy metadata path (pre-deploy sessions) ────────────────────────────

test('no order row → falls back to metadata.credit_micros and says so', async () => {
  state.event = sessionEvent({ metadata: { org_id: 'org_a', pack_id: 'starter', credit_micros: '10000000' } });
  state.order = null;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(10_000_000);
  expect(state.adjustCalls[0].metadata.legacy_metadata_grant).toBe(true);
  expect(auditActions()).toContain('billing.legacy_metadata_grant');
});

test('legacy path: a USD session records amount_total as real cash', async () => {
  state.event = sessionEvent({
    amount_total: 1000, currency: 'usd',
    metadata: { org_id: 'org_a', credit_micros: '10000000' },
  });
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].cashDeltaCents).toBe(1000);
});

test('legacy path: a NON-USD session grants credit but records NO real cash', async () => {
  // amount_total is minor units of the PRESENTMENT currency. A live INR session
  // for 88000 paise (about US$10) was being written as cash_delta_cents 88000,
  // i.e. $880 — an 88x over-count of the column tierUpgrade sums, which carried
  // the org from the free floor to t3 (a $500 rung) off a $10 payment.
  state.event = sessionEvent({
    amount_total: 88000, currency: 'inr',
    metadata: { org_id: 'org_a', credit_micros: '10000000' },
  });
  state.order = null;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(1);
  // Credit is unaffected — it comes from metadata, not from amount_total.
  expect(state.adjustCalls[0].amountMicros).toBe(10_000_000);
  // But nothing is claimed about real cash, so no tier rung can be bought.
  expect(state.adjustCalls[0].cashDeltaCents).toBeUndefined();
  expect(auditActions()).toContain('billing.legacy_metadata_grant');
});

test('legacy path: adaptive pricing (INR presented, USD settled) records the USD figure', async () => {
  // The common shape on this account: the buyer is shown INR, Stripe settles USD
  // and reports it under currency_conversion. Reading the presentment values
  // would either over-count the cash 88x or, if we simply refused anything
  // non-USD, throw away a perfectly good figure sitting in the payload.
  state.event = sessionEvent({
    amount_total: 88000, currency: 'inr',
    currency_conversion: { source_currency: 'usd', amount_total: 1000 },
    metadata: { org_id: 'org_a', credit_micros: '10000000' },
  } as any);
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].cashDeltaCents).toBe(1000);   // $10, not $880
});

test('legacy path: credit ceiling uses the SETTLED amount, not the presentment', async () => {
  // The 10x anti-corruption ceiling is computed from the amount charged. Against
  // an 88000-paise presentment it would have allowed ~$8800 of credit for a $10
  // payment — the same FX error, in the guard rather than the record.
  state.event = sessionEvent({
    amount_total: 88000, currency: 'inr',
    currency_conversion: { source_currency: 'usd', amount_total: 1000 },
    metadata: { org_id: 'org_a', credit_micros: '500000000' },  // $500 for a $10 charge
  } as any);
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.grant_unusable_metadata');
});

test('legacy path: credit_micros="NaN" grants NOTHING and is audited (the money-loss case)', async () => {
  state.event = sessionEvent({ metadata: { org_id: 'org_a', credit_micros: 'NaN' } });
  state.order = null;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.grant_unusable_metadata');
});

test('legacy path: credit_micros="1e19" is REFUSED (parseInt used to make it 1µ$ and look fine)', async () => {
  state.event = sessionEvent({ metadata: { org_id: 'org_a', credit_micros: '1e19' } });
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.grant_unusable_metadata');
});

test('legacy path: negative / zero / missing credit_micros grants nothing', async () => {
  for (const v of ['-5000000', '0', undefined]) {
    state.adjustCalls = [];
    state.event = sessionEvent({ metadata: { org_id: 'org_a', credit_micros: v } });
    state.order = null;
    await post(makeApp(), '{}');
    expect(state.adjustCalls).toHaveLength(0);
  }
});

test('legacy path: credit wildly beyond what was charged is REFUSED by the 10x ceiling', async () => {
  // $50 collected, 1000x credit claimed.
  state.event = sessionEvent({ amount_total: 5000, metadata: { org_id: 'org_a', credit_micros: '50000000000' } });
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(auditActions()).toContain('billing.grant_unusable_metadata');
});

test('legacy path: a real 20% bonus is WITHIN the ceiling and still grants', async () => {
  state.event = sessionEvent({ amount_total: 5000, metadata: { org_id: 'org_a', credit_micros: '60000000' } });
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(60_000_000);
});

test('legacy path: missing org_id grants nothing', async () => {
  state.event = sessionEvent({ metadata: { credit_micros: '10000000' } });
  state.order = null;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
});

// ── payment_status / mode guards ──────────────────────────────────────────

test('unpaid completed → no grant (waits for async_payment_succeeded)', async () => {
  state.event = sessionEvent({ payment_status: 'unpaid' });
  state.order = ORDER;
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.captureCalls).toHaveLength(0);
});

test('mode !== payment → no grant (subscription sessions are not credit purchases)', async () => {
  state.event = sessionEvent({ mode: 'subscription' });
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
});

test('async_payment_succeeded grants via the same order path', async () => {
  state.event = { ...sessionEvent({}, 'evt_async'), type: 'checkout.session.async_payment_succeeded' };
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(60_000_000);
  expect(state.adjustCalls[0].idempotencyKey).toBe('purchase:checkout:cs_1');
});

test('async_payment_failed cancels the order + audits, no grant', async () => {
  state.event = { id: 'evt_af', type: 'checkout.session.async_payment_failed', data: { object: { id: 'cs_1', metadata: { org_id: 'org_a' }, payment_method_types: ['sepa_debit'] } } };
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.markCalls).toEqual([['bo_1', 'canceled']]);
  expect(auditActions()).toContain('billing.async_payment_failed');
});

test('checkout.session.expired marks the order expired', async () => {
  state.event = { id: 'evt_exp', type: 'checkout.session.expired', data: { object: { id: 'cs_1', metadata: { org_id: 'org_a' } } } };
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.markCalls).toEqual([['bo_1', 'expired']]);
  expect(state.adjustCalls).toHaveLength(0);
});

// ── card capture ──────────────────────────────────────────────────────────

test('a paid session captures the saved card AFTER the grant', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  await post(makeApp(), '{}');
  expect(state.captureCalls).toEqual(['cs_1']);
});

test('a card-capture failure does NOT fail the webhook (the grant already landed)', async () => {
  state.event = sessionEvent();
  state.order = ORDER;
  mock.module('../paymentMethods', () => ({
    captureCardFromCheckoutSession: async () => { throw new Error('Stripe timeout'); },
    captureCardFromSetupSession: async () => { throw new Error('Stripe timeout'); },
  }));
  const { stripeWebhookHandler: h } = await import('./stripeWebhook');
  const app = new Hono();
  app.onError((e: any, c: any) => c.json({ error: String(e?.message), code: 'internal' }, 500));
  app.post('/webhooks/stripe', (c) => h(c));
  const r = await post(app, '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(1);
  // restore for the remaining tests in this file
  mock.module('../paymentMethods', () => ({
    captureCardFromCheckoutSession: async (s: any) => { state.captureCalls.push(s?.id); return null; },
    captureCardFromSetupSession: async (s: any) => { state.setupCaptureCalls.push(s?.id); return null; },
  }));
});

// ── auto top-up reconciliation ────────────────────────────────────────────

test('payment_intent.succeeded WITH topup_attempt_id reconciles the attempt', async () => {
  state.event = { id: 'evt_pi', type: 'payment_intent.succeeded', data: { object: { id: 'pi_9', metadata: { org_id: 'org_a', topup_attempt_id: 'tua_1' } } } };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.topupSucceeded).toEqual([['pi_9', 'evt_pi']]);
  expect(state.adjustCalls).toHaveLength(0);      // the grant happens inside autoTopup
});

test('payment_intent.succeeded for a PaymentIntent that is not a top-up grants nothing (purchases grant via the session)', async () => {
  state.event = { id: 'evt_pi2', type: 'payment_intent.succeeded', data: { object: { id: 'pi_10', metadata: { org_id: 'org_a' } } } };
  await post(makeApp(), '{}');
  expect(state.topupSucceeded).toHaveLength(0);
  expect(state.adjustCalls).toHaveLength(0);
});

test('payment_intent.payment_failed WITH topup_attempt_id reconciles instead of just auditing', async () => {
  state.event = { id: 'evt_pf', type: 'payment_intent.payment_failed', data: { object: { id: 'pi_11', metadata: { org_id: 'org_a', topup_attempt_id: 'tua_2' } } } };
  await post(makeApp(), '{}');
  expect(state.topupFailed).toEqual([['pi_11', 'evt_pf']]);
  expect(auditActions()).not.toContain('billing.payment_failed');
});

test('payment_intent.payment_failed for a one-off purchase audits with the org attached', async () => {
  state.event = { id: 'evt_pf2', type: 'payment_intent.payment_failed', data: { object: { id: 'pi_12', metadata: { org_id: 'org_a' }, last_payment_error: { message: 'card declined' } } } };
  await post(makeApp(), '{}');
  expect(state.topupFailed).toHaveLength(0);
  expect(auditActions()).toContain('billing.payment_failed');
});

// ── invoices (paperwork, never money) ─────────────────────────────────────

test('every invoice.* event records the invoice and grants NOTHING', async () => {
  // The trap this guards: invoice.paid fires for the SAME money the checkout
  // session already granted. Granting here too would double every purchase.
  for (const type of ['invoice.created', 'invoice.finalized', 'invoice.paid',
                      'invoice.payment_failed', 'invoice.voided', 'invoice.marked_uncollectible']) {
    state.invoiceUpserts = [];
    state.adjustCalls = [];
    state.event = { id: `evt_${type}`, type, data: { object: { id: 'in_1', status: 'paid', amount_paid: 5000, metadata: { org_id: 'org_a' } } } };
    const r = await post(makeApp(), '{}');
    expect(r.status).toBe(200);
    expect(state.invoiceUpserts).toEqual([['in_1', null]]);
    expect(state.adjustCalls).toHaveLength(0);
  }
});

test('a completed checkout records its invoice as a purchase, after the grant', async () => {
  // Recorded directly off the session too, not only via invoice.* — those events
  // only arrive if the Stripe endpoint subscribes to them, which is a dashboard
  // setting. Without this, a correctly-working deploy could show an empty
  // Invoices tab and no error anywhere.
  state.order = ORDER;
  state.event = sessionEvent({ invoice: 'in_9' }, 'evt_inv');
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(1);                  // the grant still happened
  expect(state.invoiceUpserts).toEqual([['in_9', 'purchase']]);
});

test('a checkout with no invoice makes no invoice call at all', async () => {
  state.order = ORDER;
  state.event = sessionEvent({}, 'evt_noinv');
  await post(makeApp(), '{}');
  expect(state.invoiceUpserts).toHaveLength(0);
});

// ── refunds / disputes routing ────────────────────────────────────────────

test('refund.created and refund.updated BOTH route to the refund handler', async () => {
  for (const type of ['refund.created', 'refund.updated']) {
    state.refundCalls = [];
    state.event = { id: `evt_${type}`, type, data: { object: { id: 're_1', status: 'succeeded', amount: 500 } } };
    const r = await post(makeApp(), '{}');
    expect(r.status).toBe(200);
    expect(state.refundCalls).toHaveLength(1);
  }
});

test('charge.refunded is NOT consumed (partial/pending refunds make it the wrong surface)', async () => {
  state.event = { id: 'evt_cr', type: 'charge.refunded', data: { object: { id: 'ch_1', amount_refunded: 500 } } };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.refundCalls).toHaveLength(0);
  expect(state.adjustCalls).toHaveLength(0);
});

test('a refund arriving BEFORE its grant throws → 500 so Stripe retries (never ack-and-forget)', async () => {
  state.event = { id: 'evt_early', type: 'refund.created', data: { object: { id: 're_early', status: 'succeeded', amount: 5000 } } };
  const e: any = new Error('unresolved refund re_early: no org for charge=ch_x pi=- — returning 5xx so Stripe retries');
  e.name = 'UnresolvedChargeError';
  state.refundImpl = async () => { throw e; };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(500);
  expect(((await r.json()) as any).code).toBe('internal');
});

test('the three dispute money events route to their distinct handlers', async () => {
  const map: Record<string, string> = {
    'charge.dispute.created': 'created',
    'charge.dispute.funds_withdrawn': 'withdrawn',
    'charge.dispute.funds_reinstated': 'reinstated',
    'charge.dispute.closed': 'closed',
  };
  for (const [type, kind] of Object.entries(map)) {
    state.disputeCalls = [];
    state.event = { id: `evt_${kind}`, type, data: { object: { id: 'dp_1', amount: 5000, currency: 'usd' } } };
    const r = await post(makeApp(), '{}');
    expect(r.status).toBe(200);
    expect(state.disputeCalls).toEqual([[kind, `evt_${kind}`]]);
  }
});

// ── error classification ──────────────────────────────────────────────────

test('transient grant error → 500 so Stripe retries', async () => {
  state.event = sessionEvent({}, 'evt_transient');
  state.order = ORDER;
  state.adjustImpl = async () => { throw new Error('Connection terminated unexpectedly'); };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(500);
});

test('transient failure then Stripe retry succeeds → grant lands exactly once', async () => {
  state.event = sessionEvent({}, 'evt_retry');
  state.order = ORDER;
  let n = 0;
  state.adjustImpl = async () => {
    n++;
    if (n === 1) throw new Error('deadlock detected');
    return { applied: true, balanceMicros: 60_000_000, ledgerId: 'cl_2' };
  };
  const app = makeApp();
  expect((await post(app, '{}')).status).toBe(500);
  expect((await post(app, '{}')).status).toBe(200);
  expect(state.adjustCalls).toHaveLength(2);
});

test('permanent PG error (23503) → 200 + audit row, no retry storm', async () => {
  state.event = sessionEvent({}, 'evt_perm');
  state.order = ORDER;
  const e: any = new Error('violates foreign key constraint');
  e.code = '23503';
  state.adjustImpl = async () => { throw e; };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(((await r.json()) as any).error).toBe('permanent');
  expect(auditActions()).toContain("billing.webhook_permanent_error");
  // Acked 200, so Stripe never redelivers: the order must not sit in 'paid'
  // (grant pending) forever. It is held for an operator, who is paged.
  expect(state.markCalls).toEqual([['bo_1', 'paid'], ['bo_1', 'held']]);
  expect(state.alerts.map((a: any) => a.alertKey)).toEqual(['billing.order_held']);
  expect(state.alerts[0].cause).toBe('grant_permanent_error');
});

test('a TRANSIENT grant error leaves the order paid for Stripe to retry, and pages nobody', async () => {
  state.event = sessionEvent({}, 'evt_transient');
  state.order = ORDER;
  state.adjustImpl = async () => { throw new Error('connection reset'); };
  expect((await post(makeApp(), '{}')).status).toBe(500);
  expect(state.markCalls).toEqual([['bo_1', 'paid']]);
  expect(state.alerts).toHaveLength(0);
});

test('an UnresolvedChargeError is NEVER classified permanent, even wrapped in a PG-ish shape', async () => {
  state.event = { id: 'evt_u', type: 'refund.created', data: { object: { id: 're_u', status: 'succeeded', amount: 100 } } };
  const e: any = new Error('unresolved');
  e.name = 'UnresolvedChargeError';
  e.code = '23503';                                  // even with a permanent-looking code
  state.refundImpl = async () => { throw e; };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(500);                        // must retry — the grant may land later
});

test('unknown event type → 200, nothing done', async () => {
  state.event = { id: 'evt_unk', type: 'customer.updated', data: { object: {} } };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(200);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.queries).toHaveLength(0);
});

// ── the replay guard gates money, and only money ───────────────────────────
// Stripe redelivery is the recovery mechanism, so every grant below is
// idempotent by one thing: a targetless ON CONFLICT hitting a unique key on
// credit_ledger. When that key is not enforcing, applying the event grants the
// same purchase again — silently. Refusing with a 5xx defers a grant whose money
// is already collected; applying it takes the customer's money twice.

test('a money event is REFUSED with 503 while the ledger replay guard is not enforcing', async () => {
  state.dedupReady = false;
  state.order = { id: 'bo_1', orgId: 'org_a', quotedChargeCents: 5000, quotedCreditMicros: 60_000_000, currency: 'usd' };
  state.event = {
    id: 'evt_guard', type: 'checkout.session.completed',
    data: { object: { id: 'cs_1', mode: 'payment', payment_status: 'paid', amount_total: 5000, currency: 'usd',
                      payment_intent: 'pi_1', metadata: { org_id: 'org_a' } } },
  };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(503);
  // The refusal must happen BEFORE any ledger write is attempted.
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.markCalls).toHaveLength(0);
  state.dedupReady = true;
});

test('a clawback is refused too — acking one we cannot dedup is worse than deferring it', async () => {
  state.dedupReady = false;
  state.event = { id: 'evt_rf', type: 'refund.created', data: { object: { id: 're_1', payment_intent: 'pi_1', amount: 5000 } } };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(503);
  expect(state.refundCalls).toHaveLength(0);
  state.dedupReady = true;
});

test('an event that writes no ledger row is unaffected — a repairable index is not an outage', async () => {
  state.dedupReady = false;
  // A card capture: idempotent by its own key, no credit_ledger row.
  state.event = { id: 'evt_setup', type: 'checkout.session.completed', data: { object: { id: 'cs_s', mode: 'setup' } } };
  expect((await post(makeApp(), '{}')).status).toBe(200);
  // An ignored type.
  state.event = { id: 'evt_unk2', type: 'customer.updated', data: { object: {} } };
  expect((await post(makeApp(), '{}')).status).toBe(200);
  state.dedupReady = true;
});

test('the guard runs AFTER signature verification, so it cannot be used to probe schema state', async () => {
  state.dedupReady = false;
  state.verifyThrows = new Error('bad sig');
  state.event = { id: 'evt_x', type: 'checkout.session.completed', data: { object: { id: 'cs_x', mode: 'payment' } } };
  const r = await post(makeApp(), '{}');
  expect(r.status).toBe(400);           // not 503 — an unauthenticated caller learns nothing
  state.verifyThrows = null;
  state.dedupReady = true;
});

test('MONEY_EVENTS names every handled type that writes a credit_ledger row', async () => {
  const { MONEY_EVENTS } = await import('./stripeWebhook');
  const src = await Bun.file(new URL('./stripeWebhook.ts', import.meta.url)).text();
  // Every `case '<type>'` the switch handles.
  const handled = [...src.matchAll(/^      case '([a-z_.]+)':/gm)].map((m) => m[1]);
  expect(handled.length).toBeGreaterThan(15);
  for (const t of MONEY_EVENTS) {
    expect(handled, `${t} is gated but no longer handled — the set has drifted`).toContain(t);
  }
});
