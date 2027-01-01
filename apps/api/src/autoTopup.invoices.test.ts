// Auto top-up charged THROUGH a Stripe invoice (flags.topup_invoices).
//
// Same money as the PaymentIntent route, one extra artifact: a numbered invoice
// with a PDF. Three properties are worth a test each, and all three are ways to
// lose or double a customer's money:
//
//   THE REAPER MUST NOT REPLAY A PAYMENTINTENT. An invoice-mode attempt never
//   spent its idempotency key on a PaymentIntent, so a "replay" of that create
//   is not a replay at all — Stripe has never seen the key, and it would raise a
//   SECOND off-session charge next to the one the invoice already made. Nothing
//   can collapse that pair afterwards.
//
//   AN UNPAID INVOICE MUST NOT BE LEFT OPEN. An open invoice is a live
//   receivable: Stripe emails the customer about it and shows it on their
//   account, for a top-up we have already recorded as failed.
//
//   A PROCESSING CHARGE IS NOT A FAILED CHARGE. If the PaymentIntent is still
//   capturing, voiding the invoice would cancel a payment that may be seconds
//   from succeeding. The row keeps its slot and the webhook settles it.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/autoTopup.invoices.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

const CFG_NUM: Record<string, number> = {
  'billing.auto_topup_min_amount_usd': 5,
  'billing.auto_topup_max_amount_usd': 2000,
  'billing.auto_topup_daily_cap_usd': 500,
  'billing.auto_topup_max_attempts_per_day': 6,
  'billing.auto_topup_cooldown_minutes': 15,
};

const state: any = {
  flagOn: true,
  invoiceFlagOn: true,
  cfgNum: { ...CFG_NUM },
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] | ((q: any) => any[]) }[],
  account: null as any,
  card: null as any,
  adjustCalls: [] as any[],
  suspendCalls: [] as any[],
  audits: [] as any[],
  // Stripe call log — order matters, so one list for all of it.
  calls: [] as any[],
  piCreate: [] as any[],
  invoiceCreateImpl: null as null | ((args: any, opts: any) => Promise<any>),
  invoicePayImpl: null as null | ((id: string, args: any, opts: any) => Promise<any>),
  invoiceRetrieveImpl: null as null | ((id: string, args: any) => Promise<any>),
  piUpdateThrows: null as any,
  invCreateArgs: [] as any[],
  itemCreateArgs: [] as any[],
};

const cfg = { ...(await import('./config')) };
mock.module('./config', () => ({
  ...cfg,
  cfgBool: (k: string) => (
    k === 'flags.auto_topup' ? state.flagOn
      : k === 'flags.topup_invoices' ? state.invoiceFlagOn
        : cfg.cfgBool(k)
  ),
  cfgNumber: (k: string) => (k in state.cfgNum ? state.cfgNum[k] : cfg.cfgNumber(k)),
}));

const lockedAccountRows = () => {
  const a = state.account;
  if (!a) return [];
  return [{
    balance_micros: a.balanceMicros,
    auto_topup_enabled: a.autoTopupEnabled,
    threshold: a.autoTopupThresholdMicros,
    amount: a.autoTopupAmountMicros,
    pm_id: a.autoTopupPaymentMethodId,
    suspended_at: a.autoTopupSuspendedAt,
  }];
};

mock.module('./db/client', () => {
  const execute = async (q: any) => {
    const r = rendered(q);
    state.queries.push(r);
    for (const h of state.handlers) {
      if (r.sql.includes(h.match)) return typeof h.rows === 'function' ? h.rows(r) : h.rows;
    }
    if (r.sql.includes('FOR UPDATE') && r.sql.includes('credit_accounts')) return lockedAccountRows();
    // An in-flight attempt moving to requires_action, as a real UPDATE … RETURNING reports it.
    if (r.sql.includes("SET state = 'requires_action'")) return [{ id: 'moved' }];
    return [];
  };
  return {
    db: {
      execute,
      transaction: async (fn: any) => fn({ execute }),
    },
  };
});

mock.module('./credits', () => ({
  applyCreditAdjustment: async (a: any) => { state.adjustCalls.push(a); return { applied: true, balanceMicros: 0, ledgerId: 'cl_1' }; },
  getAccount: async (orgId: string) => state.account ?? { orgId, balanceMicros: 0 },
  suspendAutoTopup: async (orgId: string, reason: string) => { state.suspendCalls.push([orgId, reason]); },
  clearAutoTopupSuspension: async () => true,
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
}));

mock.module('./tierUpgrade', () => ({ maybeEvaluateOrg: async () => {} }));

mock.module('./paymentMethods', () => ({
  getPaymentMethodById: async (id: string) => (state.card?.id === id ? state.card : null),
  markPaymentMethodGone: async () => {},
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
}));

// The mirror is exercised by its own tests; here it only has to not explode.
mock.module('./billingInvoices', () => ({
  upsertInvoice: async (inv: any) => { state.calls.push(['upsert', inv?.id, inv?.status]); return 'org_a'; },
  attachInvoiceToAttempt: async (attemptId: string, invoiceId: string) => { state.calls.push(['attach', attemptId, invoiceId]); },
  invoicePaymentIntentId: (inv: any) => (typeof inv?.payment_intent === 'string' ? inv.payment_intent : (inv?.payment_intent?.id ?? null)),
}));

const PAID_INVOICE = { id: 'in_1', status: 'paid', payment_intent: { id: 'pi_inv', status: 'succeeded' }, amount_due: 5900, amount_paid: 5900 };

mock.module('./stripe', () => ({
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => { state.piCreate.push({ args, opts }); state.calls.push(['pi.create', opts?.idempotencyKey]); return { id: 'pi_bare', status: 'succeeded' }; },
      retrieve: async (id: string) => { state.calls.push(['pi.retrieve', id]); return { id, status: 'succeeded' }; },
      update: async (id: string, args: any) => {
        state.calls.push(['pi.update', id, args?.metadata?.topup_attempt_id ?? null]);
        if (state.piUpdateThrows) throw state.piUpdateThrows;
        return { id };
      },
      list: async () => ({ data: [] }),
    },
    invoices: {
      create: async (args: any, opts: any) => {
        state.invCreateArgs.push(args);
        state.calls.push(['inv.create', opts?.idempotencyKey, args?.auto_advance, args?.pending_invoice_items_behavior]);
        if (state.invoiceCreateImpl) return state.invoiceCreateImpl(args, opts);
        return { id: 'in_1', status: 'draft' };
      },
      finalizeInvoice: async (id: string, args: any, opts: any) => {
        state.calls.push(['inv.finalize', id, opts?.idempotencyKey]);
        return { id, status: 'open', payment_intent: 'pi_inv', number: 'PT-0001' };
      },
      pay: async (id: string, args: any, opts: any) => {
        state.calls.push(['inv.pay', id, opts?.idempotencyKey]);
        if (state.invoicePayImpl) return state.invoicePayImpl(id, args, opts);
        return PAID_INVOICE;
      },
      voidInvoice: async (id: string) => { state.calls.push(['inv.void', id]); return { id, status: 'void' }; },
      retrieve: async (id: string, args: any) => {
        state.calls.push(['inv.retrieve', id]);
        if (state.invoiceRetrieveImpl) return state.invoiceRetrieveImpl(id, args);
        return PAID_INVOICE;
      },
      del: async (id: string) => { state.calls.push(['inv.del', id]); return { id, deleted: true }; },
    },
    invoiceItems: {
      create: async (args: any, opts: any) => { state.itemCreateArgs.push(args); state.calls.push(['item.create', args?.invoice, args?.amount, opts?.idempotencyKey]); return { id: 'ii_1' }; },
    },
  }),
}));

const { sweepAutoTopups, topupInvoiceParams } = await import('./autoTopup');

const M = 1_000_000;
const CARD = {
  id: 'pm_row1', orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
  brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, isDefault: true, detachedAt: null, createdAt: new Date(),
};
const ACCOUNT = (over: any = {}) => ({
  orgId: 'org_a', balanceMicros: 1 * M, autoTopupEnabled: true,
  autoTopupThresholdMicros: 10 * M, autoTopupAmountMicros: 50 * M,
  autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: null, negativeSince: null, ...over,
});
const candidateRows = () => [{ org_id: 'org_a', balance_micros: 1 * M, threshold: 10 * M, amount: 50 * M, pm_id: 'pm_row1' }];

function setupSweep() {
  state.handlers = [
    { match: 'FROM credit_accounts ca', rows: candidateRows() },
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [] },      // reaper: nothing stale
    { match: 'charged_cents_24h', rows: [{ last_min_ago: null, attempts_24h: 0, charged_cents_24h: 0 }] },
  ];
  state.account = ACCOUNT();
  state.card = CARD;
}

/** A stale invoice-mode attempt for the reaper to reconcile. */
const STALE_INVOICE = (over: any = {}) => ({
  id: 'tua_inv', org_id: 'org_a', state: 'processing', charge_cents: 5900, credit_micros: 59_000_000,
  stripe_payment_intent_id: null, payment_method_id: 'pm_row1', stripe_idempotency_key: 'topup_tua_inv',
  charge_mode: 'invoice', stripe_invoice_id: 'in_1', age_min: 45, ...over,
});
const reaperOnly = (row: any) => [
  { match: 'FROM topup_attempts\n     WHERE state IN', rows: [row] },
  { match: 'FROM credit_accounts ca', rows: [] },
];

const kinds = () => state.calls.map((c: any) => c[0]);

beforeEach(() => {
  state.flagOn = true;
  state.invoiceFlagOn = true;
  state.cfgNum = { ...CFG_NUM };
  state.queries = [];
  state.handlers = [];
  state.account = null;
  state.card = null;
  state.adjustCalls = [];
  state.suspendCalls = [];
  state.audits = [];
  state.calls = [];
  state.piCreate = [];
  state.invoiceCreateImpl = null;
  state.invoicePayImpl = null;
  state.invoiceRetrieveImpl = null;
  state.piUpdateThrows = null;
  state.invCreateArgs = [];
  state.itemCreateArgs = [];
});

// ── the happy path ────────────────────────────────────────────────────────

test('a top-up is raised, finalized and paid as ONE invoice, and grants exactly once', async () => {
  setupSweep();
  await sweepAutoTopups();

  expect(kinds()).toEqual([
    'inv.create', 'item.create', 'inv.finalize', 'attach', 'upsert',
    'pi.update', 'inv.pay', 'upsert',
  ]);
  // Never the bare-PaymentIntent route while the flag is on.
  expect(state.piCreate).toHaveLength(0);
  // The grant is keyed on the attempt, so the webhook arriving later is a no-op.
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toMatch(/^topup:tua_/);
  expect(state.adjustCalls[0].cashDeltaCents).toBe(5900);
  expect(state.adjustCalls[0].externalRef).toBe('pi_inv');
});

test('each Stripe call carries its OWN key derived from the attempt, so a retry converges on one invoice', async () => {
  setupSweep();
  await sweepAutoTopups();
  const keyed = Object.fromEntries(
    state.calls.filter((c: any) => ['inv.create', 'inv.finalize', 'inv.pay'].includes(c[0]))
      .map((c: any) => [c[0], c[0] === 'inv.create' ? c[1] : c[2]]),
  );
  const item = state.calls.find((c: any) => c[0] === 'item.create');
  expect(keyed['inv.create']).toMatch(/^topup_tua_.*:inv$/);
  expect(item[3]).toMatch(/^topup_tua_.*:item$/);
  expect(keyed['inv.finalize']).toMatch(/^topup_tua_.*:fin$/);
  expect(keyed['inv.pay']).toMatch(/^topup_tua_.*:pay$/);
});

test('the invoice is raised with dunning OFF and pending items EXCLUDED', async () => {
  // auto_advance:true would let Stripe retry the card on its own schedule, outside
  // the sweep's cooldown, daily cap and attempt budget. pending_invoice_items_behavior
  // 'exclude' stops an unrelated pending item being swept in and charged with it.
  setupSweep();
  await sweepAutoTopups();
  const create = state.calls.find((c: any) => c[0] === 'inv.create');
  expect(create[2]).toBe(false);            // auto_advance
  expect(create[3]).toBe('exclude');
  const item = state.calls.find((c: any) => c[0] === 'item.create');
  expect(item[1]).toBe('in_1');             // attached to THIS invoice, not left pending
  expect(item[2]).toBe(5900);
});

test('the invoice PaymentIntent is stamped with the attempt id BEFORE it is paid', async () => {
  // Stripe does not copy invoice metadata onto the PaymentIntent it creates, and
  // the webhook settles a top-up off pi.metadata.topup_attempt_id. Without this
  // stamp a charge whose sweep died mid-flight takes the money and never grants.
  setupSweep();
  await sweepAutoTopups();
  const order = kinds();
  expect(order.indexOf('pi.update')).toBeLessThan(order.indexOf('inv.pay'));
  const upd = state.calls.find((c: any) => c[0] === 'pi.update');
  expect(upd[1]).toBe('pi_inv');
  expect(upd[2]).toMatch(/^tua_/);
});

test('the attempt records charge_mode=invoice with the same statement that claims the slot', async () => {
  setupSweep();
  await sweepAutoTopups();
  const upd = state.queries.find((q: any) => /SET state = .*charge_mode/s.test(q.sql) || (q.sql.includes('charge_mode') && q.sql.includes("state = ")));
  expect(upd).toBeTruthy();
  expect(upd.params).toContain('invoice');
});

// ── failure handling ──────────────────────────────────────────────────────

test('an SCA-blocked invoice suspends the org AND voids the invoice', async () => {
  setupSweep();
  state.invoicePayImpl = async (id: string) => ({ id, status: 'open', payment_intent: { id: 'pi_inv', status: 'requires_action' } });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(0);                    // nothing granted
  expect(state.suspendCalls[0][1]).toBe('authentication required');
  expect(kinds()).toContain('inv.void');
});

test('a STILL-PROCESSING capture is left alone — not voided, not suspended, not granted', async () => {
  setupSweep();
  state.invoicePayImpl = async (id: string) => ({ id, status: 'open', payment_intent: { id: 'pi_inv', status: 'processing' } });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.suspendCalls).toHaveLength(0);
  expect(kinds()).not.toContain('inv.void');
});

test('a hard decline settles the attempt failed and voids the receivable', async () => {
  setupSweep();
  state.invoicePayImpl = async () => {
    const e: any = new Error('Your card was declined.');
    e.type = 'StripeCardError'; e.code = 'card_declined'; e.decline_code = 'insufficient_funds';
    throw e;
  };
  // handleChargeError writes 'failed'; the void guard re-reads the row to make
  // sure the failure really was definitive before closing the invoice.
  state.handlers.push(
    { match: 'SELECT state FROM topup_attempts', rows: [{ state: 'failed' }] },
    { match: 'SELECT stripe_invoice_id FROM topup_attempts', rows: [{ stripe_invoice_id: 'in_1' }] },
  );
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.suspendCalls[0][1]).toContain('card declined');
  expect(kinds()).toContain('inv.void');
});

test('an UNKNOWN outcome keeps both the slot and the invoice — the charge may have landed', async () => {
  setupSweep();
  state.invoicePayImpl = async () => {
    const e: any = new Error('connection terminated');
    e.type = 'StripeConnectionError';
    throw e;
  };
  state.handlers.push({ match: 'SELECT state FROM topup_attempts', rows: [{ state: 'processing' }] });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(0);
  expect(kinds()).not.toContain('inv.void');                    // voiding could cancel a real charge
});

test('a failed metadata stamp does not abort the charge', async () => {
  // The stamp is a best-effort convenience: reconcileTopup* also resolves an
  // attempt by PaymentIntent id, so losing it costs nothing.
  setupSweep();
  state.piUpdateThrows = new Error('stripe hiccup');
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(1);
});

// ── the reaper ────────────────────────────────────────────────────────────

test('the reaper NEVER replays a PaymentIntent for an invoice-mode attempt', async () => {
  // The double-charge trap: that idempotency key was never spent on a
  // PaymentIntent, so a replay would be a brand-new off-session charge on top of
  // the invoice's own — and no idempotency key can collapse the pair.
  state.handlers = reaperOnly(STALE_INVOICE());
  state.card = CARD;
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(kinds()).toContain('inv.retrieve');
  expect(state.adjustCalls).toHaveLength(1);                    // settled from the PAID invoice
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_inv');
});

test('the reaper settles an SCA-blocked invoice and voids it', async () => {
  state.handlers = reaperOnly(STALE_INVOICE());
  state.card = CARD;
  state.invoiceRetrieveImpl = async (id: string) => ({ id, status: 'open', payment_intent: { id: 'pi_inv', status: 'requires_action' } });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.suspendCalls[0][1]).toBe('authentication required');
  expect(kinds()).toContain('inv.void');
});

test('an attempt with NO invoice id replays the invoice create — which can never charge anyone', async () => {
  // Unlike the PaymentIntent replay, this one is free of risk in both directions:
  // a key Stripe has seen replays the original invoice (settle it), and a key it
  // has not seen produces an empty DRAFT, which proves no charge was ever raised.
  state.handlers = reaperOnly(STALE_INVOICE({ stripe_invoice_id: null }));
  state.card = CARD;
  state.invoiceCreateImpl = async () => ({ id: 'in_draft', status: 'draft', amount_due: 0 });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(kinds()).toContain('inv.del');                         // the empty draft is cleaned up
  expect(state.adjustCalls).toHaveLength(0);
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("failure_code = 'abandoned'");
});

test('a replayed invoice that Stripe already PAID settles instead of being abandoned', async () => {
  state.handlers = reaperOnly(STALE_INVOICE({ stripe_invoice_id: null }));
  state.card = CARD;
  state.invoiceCreateImpl = async () => ({ id: 'in_1', status: 'open', amount_due: 5900 });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_inv');
  expect(kinds()).not.toContain('inv.del');
});

// ── what the invoice says ─────────────────────────────────────────────────

test('the invoice names what was bought and the org it was bought for', async () => {
  setupSweep();
  await sweepAutoTopups();
  const inv = state.invCreateArgs[0];
  expect(inv.description).toMatch(/^Prepaid credit added to your organization's Platinum balance/);
  expect(inv.custom_fields).toEqual([{ name: 'Organization ID', value: 'org_a' }]);
  expect(state.itemCreateArgs[0].description).toBe('Platinum compute credits (auto top-up)');
  expect(state.itemCreateArgs[0].amount).toBe(5900);
});

test('the reaper replays the EXACT invoice body the sweep sent — Stripe refuses a replay that differs', async () => {
  // Under the `:inv` key a differing body is an idempotency_error, and the reaper
  // reads that as "inconclusive" and holds the org's top-up slot. One builder
  // feeds both calls; this pins that they cannot drift apart.
  setupSweep();
  await sweepAutoTopups();
  const sent = state.invCreateArgs[0];
  const attemptId = sent.metadata.topup_attempt_id;
  expect(sent).toEqual(topupInvoiceParams('org_a', attemptId, CARD as any));

  state.calls = []; state.invCreateArgs = []; state.queries = [];
  state.handlers = reaperOnly(STALE_INVOICE({ id: attemptId, stripe_invoice_id: null }));
  state.invoiceCreateImpl = async () => ({ id: 'in_1', status: 'open', amount_due: 5900 });
  await sweepAutoTopups();
  expect(state.invCreateArgs).toHaveLength(1);
  expect(state.invCreateArgs[0]).toEqual(sent);
});

// ── the flag ──────────────────────────────────────────────────────────────

test('with the flag OFF the bare PaymentIntent route is used and no invoice is raised', async () => {
  state.invoiceFlagOn = false;
  setupSweep();
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(kinds()).not.toContain('inv.create');
  expect(state.adjustCalls).toHaveLength(1);
});

test('an attempt claimed under the invoice route is reaped as one even after the flag flips off', async () => {
  // Recovery reads charge_mode from the ROW. Reading the live flag instead would
  // send a mid-flight invoice attempt down the PaymentIntent replay — the double
  // charge again, this time triggered by an operator toggling a flag.
  state.invoiceFlagOn = false;
  state.handlers = reaperOnly(STALE_INVOICE());
  state.card = CARD;
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(kinds()).toContain('inv.retrieve');
});
