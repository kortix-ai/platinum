// Refunds and disputes — the clawback properties.
//
// The four that matter:
//   • a PARTIAL refund claws back only its own portion, never the whole charge;
//   • only status === 'succeeded' moves money (a pending or failed refund never
//     reached the customer, so clawing it back would take money they still hold);
//   • withdrawn + reinstated NET TO ZERO, via two DISTINCT idempotency keys — one
//     shared key would make the reinstatement a silent no-op and leave a customer
//     who WON their dispute permanently short. The withdrawal is credit-denominated
//     and clamped exactly like a refund, so the pair only still nets to zero
//     because the reinstatement REPLAYS the recorded withdrawal row rather than
//     recomputing from the disputed cash;
//   • a refund arriving BEFORE its purchase grant THROWS so Stripe retries. Acking
//     it would drop the clawback forever, which is the default failure mode of
//     every "log and return 200" webhook.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/refunds.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

// Comfortably larger than any refund amount exercised below ($50 max pre-clamp),
// so tests that never touch `state.granted` keep exercising the unclamped path
// they were written against.
const DEFAULT_GRANTED_MICROS = 10_000_000_000;

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] }[],
  adjustCalls: [] as any[],
  audits: [] as any[],
  order: null as any,
  markCalls: [] as any[],
  // [refundId, state, failureCode] for every markRefundRequestState call.
  refundRequestStates: [] as any[],
  chargeRetrieve: null as null | ((id: string) => Promise<any>),
  piRetrieve: null as null | ((id: string) => Promise<any>),
  sessionList: null as null | ((args: any) => Promise<any>),
  // false => this dispute has NO recorded withdrawal, so a reinstate must refuse.
  withdrawalRecorded: true as boolean,
  // The SIGNED µ$ on that recorded `dispute:<id>:withdrawn` row. A reinstatement
  // credits its magnitude and nothing else — it never re-derives from d.amount —
  // so this is the number the reinstate assertions are really about. Default
  // −50 000 000 == the 5000¢ dispute event, the 1:1 case the pair started as.
  withdrawnMicros: -50_000_000 as number,
  // The identity metadata that withdrawal row carries forward.
  withdrawalMeta: { payment_intent: 'pi_1', checkout_session: null, order_id: null } as any,
  // Per-test override for grantedMicrosFor's SUM query. null = DEFAULT_GRANTED_MICROS.
  // `granted` is the NET (after prior clawbacks); `gross` is what was originally
  // granted and defaults to it. They differ only for a payment already refunded.
  granted: null as null | number,
  gross: null as null | number,
  // true => a ledger row already carries `refund:<id>`, i.e. this delivery is a
  // redelivery of a clawback that has already moved money.
  refundAlreadyApplied: false as boolean,
};

// Rendered SQL binds every value as a parameter, so the two `idempotency_key`
// probes (dispute-withdrawal vs refund-already-applied) are indistinguishable by
// SQL text alone — they are told apart by the KEY they bind.
const boundKey = (r: { params: any[] }, prefix: string) =>
  r.params.some((p) => typeof p === 'string' && p.startsWith(prefix));

mock.module('./db/client', () => {
  const db: any = {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      // grantedMicrosFor's aggregate — matched independently of `state.handlers`
      // (whitespace in the template makes a single-line `.includes` match brittle,
      // and this query must answer for every refund test, not just the ones that
      // opt into a handler for it).
      const sql = r.sql.toLowerCase();
      // A reinstatement may only credit when this dispute actually withdrew funds
      // first, otherwise a lone/redelivered funds_reinstated mints credit from
      // nothing. Default to "withdrawal on record" so the normal dispute tests
      // exercise the money path; set state.withdrawalRecorded = false to drive the
      // unmatched case. Matched on the COLUMN, not the key text: the key is bound
      // as a parameter, so ':withdrawn' never appears in the rendered SQL.
      if (sql.includes('credit_ledger') && sql.includes('idempotency_key')) {
        // The refund path probes this ONLY to tell a redelivery apart from a
        // genuine "nothing was ever granted here", so it must not answer for the
        // dispute-withdrawal probe (and vice versa).
        if (boundKey(r, 'refund:')) return state.refundAlreadyApplied ? [{ org_id: 'org_a' }] : [];
        // The withdrawal row a reinstatement replays: org, SIGNED amount, and the
        // payment identity. The amount is what the reinstatement credits back.
        return state.withdrawalRecorded === false
          ? []
          : [{ org_id: 'org_a', amount_micros: state.withdrawnMicros, metadata: state.withdrawalMeta }];
      }
      if (sql.includes('credit_ledger') && sql.includes('external_ref') && sql.includes('sum(amount_micros')) {
        const net = state.granted ?? DEFAULT_GRANTED_MICROS;
        return [{ net, gross: state.gross ?? net }];
      }
      for (const h of state.handlers) if (r.sql.includes(h.match)) return h.rows;
      return [];
    },
  };
  // withPaymentLock runs its body in a transaction; the fake runs it inline.
  db.transaction = async (fn: any) => fn(db);
  return { db };
});

mock.module('./credits', () => ({
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
  suspendAutoTopup: async () => {},
  applyCreditAdjustment: async (a: any) => {
    state.adjustCalls.push(a);
    return { applied: true, balanceMicros: -1234, ledgerId: 'cl_x' };
  },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
  getOrderBySession: async (id: string) => (state.order?.stripeSessionId === id ? state.order : null),
  markOrderState: async (id: string, s: string) => { state.markCalls.push([id, s]); return true; },
  // Bookkeeping only — it closes out an operator-issued refund's request row so
  // a slow-rail refund settled by webhook stops reading 'pending'. Captured
  // rather than ignored so the assertions below can pin WHEN it fires: a refund
  // that did not succeed must never mark its request row done.
  markRefundRequestState: async (id: string, s: string, failure?: any) => {
    state.refundRequestStates.push([id, s, failure?.code ?? null]);
  },
}));

mock.module('./stripe', () => ({
  getStripe: () => ({
    refunds: { retrieve: async (id: string) => ({ id }) },
    charges: { retrieve: async (id: string) => (state.chargeRetrieve ? state.chargeRetrieve(id) : { id, payment_intent: null, customer: null, metadata: {} }) },
    paymentIntents: { retrieve: async (id: string) => (state.piRetrieve ? state.piRetrieve(id) : { id, customer: null, metadata: {} }) },
    checkout: { sessions: { list: async (a: any) => (state.sessionList ? state.sessionList(a) : { data: [] }) } },
  }),
}));

const {
  handleRefund, handleDisputeCreated, handleDisputeFundsWithdrawn,
  handleDisputeFundsReinstated, handleDisputeClosed, resolveOrgForCharge, UnresolvedChargeError,
} = await import('./refunds');

beforeEach(() => {
  state.queries = [];
  state.handlers = [];
  state.adjustCalls = [];
  state.audits = [];
  state.order = null;
  state.markCalls = [];
  state.refundRequestStates = [];
  state.chargeRetrieve = null;
  state.piRetrieve = null;
  state.sessionList = null;
  state.granted = null;
  state.gross = null;
  state.refundAlreadyApplied = false;
  state.withdrawalRecorded = true;
  state.withdrawnMicros = -50_000_000;
  state.withdrawalMeta = { payment_intent: 'pi_1', checkout_session: null, order_id: null };
});

/** Resolve org_a the cheapest way: a ledger row already references the PI. */
function resolvableViaLedger(pi = 'pi_1') {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: pi, customer: 'cus_1', metadata: {} });
}

const refundEvent = (over: any = {}, type = 'refund.created', evtId = 'evt_r1') => ({
  id: evtId, type,
  data: { object: { id: 're_1', status: 'succeeded', amount: 5000, currency: 'usd', charge: 'ch_1', payment_intent: 'pi_1', reason: 'requested_by_customer', ...over } },
});

const disputeEvent = (type: string, over: any = {}, evtId = 'evt_d1') => ({
  id: evtId, type,
  data: { object: { id: 'dp_1', amount: 5000, currency: 'usd', charge: 'ch_1', payment_intent: 'pi_1', reason: 'fraudulent', status: 'needs_response', ...over } },
});

// ── refunds ───────────────────────────────────────────────────────────────

test('a full refund claws back the full amount as a NEGATIVE refund row', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent());
  expect(state.adjustCalls).toHaveLength(1);
  const a = state.adjustCalls[0];
  expect(a.orgId).toBe('org_a');
  expect(a.amountMicros).toBe(-50_000_000);          // 5000¢ × 10 000
  expect(a.type).toBe('refund');
  expect(a.idempotencyKey).toBe('refund:re_1');
  expect(a.externalRef).toBe('re_1');
  expect(a.actorType).toBe('stripe');
});

test('a PARTIAL refund claws back ONLY its portion', async () => {
  resolvableViaLedger();
  // $50 charge, $12.34 refunded.
  await handleRefund(refundEvent({ amount: 1234 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-12_340_000);
  expect(state.adjustCalls[0].amountMicros).not.toBe(-50_000_000);
});

test('two partial refunds of one charge each claw back their own amount under DISTINCT keys', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ id: 're_a', amount: 1000 }));
  await handleRefund(refundEvent({ id: 're_b', amount: 2500 }, 'refund.created', 'evt_r2'));
  expect(state.adjustCalls.map((a: any) => [a.idempotencyKey, a.amountMicros]))
    .toEqual([['refund:re_a', -10_000_000], ['refund:re_b', -25_000_000]]);
});

test('refund.created and refund.updated for ONE refund share the key → a single clawback', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({}, 'refund.created', 'evt_c'));
  await handleRefund(refundEvent({}, 'refund.updated', 'evt_u'));
  expect(state.adjustCalls).toHaveLength(2);
  // Two calls, ONE key — credits.ts's UNIQUE(idempotency_key) collapses them. The
  // key is deliberately NOT the event id, which differs between the two events.
  expect(state.adjustCalls[0].idempotencyKey).toBe('refund:re_1');
  expect(state.adjustCalls[1].idempotencyKey).toBe('refund:re_1');
});

test('the key is the REFUND id, never the event id (that would claw back twice)', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({}, 'refund.updated', 'evt_different'));
  expect(state.adjustCalls[0].idempotencyKey).not.toContain('evt_');
  expect(state.adjustCalls[0].stripeEventId).toBeUndefined();
});

test('pending / failed / canceled refunds move NO money', async () => {
  for (const status of ['pending', 'failed', 'canceled', 'requires_action']) {
    state.adjustCalls = [];
    resolvableViaLedger();
    await handleRefund(refundEvent({ status }));
    expect(state.adjustCalls).toHaveLength(0);
  }
});

// An operator-issued refund's request row is written 'pending' at claim time and
// is only ever advanced by whoever learns the terminal status. For a refund on a
// slow rail that is the WEBHOOK, hours later — so these two assertions are what
// stop the panel showing an in-flight refund that has already resolved.
test('a SETTLED refund closes out its request row', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ id: 're_slow' }));
  expect(state.refundRequestStates).toEqual([['re_slow', 'succeeded', null]]);
});

test('a FAILED refund marks the request row failed, and still moves no money', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ id: 're_bad', status: 'failed', failure_reason: 'expired_or_canceled_card' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.refundRequestStates).toEqual([['re_bad', 'failed', 'failed']]);
});

test('a still-PENDING refund leaves its request row alone', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ id: 're_wait', status: 'pending' }));
  // Neither settled nor dead: writing anything here would be a guess, and
  // 'pending' is already what the row says.
  expect(state.refundRequestStates).toHaveLength(0);
});

test('a refund with no id is ignored', async () => {
  await handleRefund(refundEvent({ id: undefined }));
  expect(state.adjustCalls).toHaveLength(0);
});

test('a non-USD refund is REFUSED (×10 000 would be wrong by the FX rate) and audited', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ currency: 'eur' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_refused');
});

test('a nonsense refund amount is REFUSED, not clawed back', async () => {
  for (const amount of [0, -100, 1.5, NaN, Infinity, '5000' as any, null as any, 1e12]) {
    state.adjustCalls = [];
    state.audits = [];
    resolvableViaLedger();
    await handleRefund(refundEvent({ amount }));
    expect(state.adjustCalls).toHaveLength(0);
    expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_refused');
  }
});

test('the clawback row records BOTH names of the payment, so a LATER refund can see it', async () => {
  // grantedMicrosFor() finds prior clawbacks through metadata, never through
  // external_ref (which is the refund id). Drop either and two partial refunds
  // each clamp against the full original grant and can reverse it twice.
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_1', metadata: {} });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  await handleRefund(refundEvent());
  const m = state.adjustCalls[0].metadata;
  expect(m.payment_intent).toBe('pi_1');
  expect(m.checkout_session).toBe('cs_1');
});

test('a resolved refund marks the order refunded', async () => {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_1', metadata: {} });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1' };
  await handleRefund(refundEvent());
  expect(state.markCalls).toEqual([['bo_1', 'refunded']]);
  expect(state.adjustCalls[0].metadata.order_id).toBe('bo_1');
});

// ── the basis: a clawback is denominated in CREDIT, not in cash ───────────

/** Resolve org_a AND the frozen quote, the way a real purchase refund does. */
function resolvableWithOrder(order: any) {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_1', metadata: {}, amount: order.quotedChargeCents, currency: 'usd' });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = order;
}

// $500 charged, $600 granted — the pack that leaked $100 of free credit on every
// full refund while the clawback was denominated in cash.
const BONUS_ORDER = {
  id: 'bo_bonus', orgId: 'org_a', stripeSessionId: 'cs_1',
  quotedChargeCents: 50_000, quotedCreditMicros: 600_000_000, currency: 'usd',
};

test('a BONUS pack: a FULL cash refund revokes the FULL grant, bonus included', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));      // $500 cash back
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-600_000_000);   // not -500_000_000
  expect(state.adjustCalls[0].metadata.clawback_basis).toBe('order.quote(full)');
});

test('a BONUS pack: a HALF cash refund revokes half the GRANT, not half the cash', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ amount: 25_000 }));      // $250 cash back
  expect(state.adjustCalls[0].amountMicros).toBe(-300_000_000);   // not -250_000_000
});

test('two half refunds of a bonus pack revoke the whole grant and no more', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ id: 're_h1', amount: 25_000 }));
  // The first clawback is now on the ledger, so the net remaining grant is halved.
  state.granted = 300_000_000;
  await handleRefund(refundEvent({ id: 're_h2', amount: 25_000 }, 'refund.created', 'evt_r2'));
  const total = state.adjustCalls.reduce((s: number, a: any) => s + a.amountMicros, 0);
  expect(total).toBe(-600_000_000);
});

test('a 1:1 pack (no bonus) still claws back exactly the cash', async () => {
  resolvableWithOrder({ ...BONUS_ORDER, quotedChargeCents: 5_000, quotedCreditMicros: 50_000_000 });
  state.granted = 50_000_000;
  await handleRefund(refundEvent({ amount: 5_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-50_000_000);
});

test('with NO frozen quote, the charge total is the exchange rate (legacy grants keep no bonus)', async () => {
  // No billing_orders row, but the charge says $500 was collected and the ledger
  // says $600 was granted — enough to reverse the whole grant on a full refund.
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_1', metadata: {}, amount: 50_000, currency: 'usd' });
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-600_000_000);
  expect(state.adjustCalls[0].metadata.clawback_basis).toBe('charge.amount(full)');
});

test('with neither a quote nor a charge total, the cash amount is the basis', async () => {
  resolvableViaLedger();                                   // charge carries no `amount`
  state.granted = 600_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-500_000_000);
  expect(state.adjustCalls[0].metadata.clawback_basis).toBe('cash');
});

// ── the clamp: never claw back more than the payment actually granted ─────

test('a charge that granted NOTHING is not clawed back at all, and is audited', async () => {
  resolvableViaLedger();
  state.granted = 0;
  await handleRefund(refundEvent());
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_nothing_granted');
});

// THE GAP THE HEADER CLAIMED WAS CLOSED AND WAS NOT. The test above covers a
// charge that granted nothing AND NEVER WILL — unusable metadata, a mismatch we
// refused, a clawback that already landed. Acking those is right. It does not
// cover the refund that merely OVERTOOK its own grant, which resolves fine,
// finds granted == 0, and used to ack 200 — after which Stripe never redelivers
// and the grant lands unopposed.
//
// MEASURED end to end on a live control plane with real test-mode events before
// this was fixed: pay $5, refund it, deliver refund.created before
// checkout.session.completed. The refund acked "nothing to claw back", the grant
// then applied, and the org finished +$5.00 in credit for money that had already
// gone back to the customer's card. The audit row said status=error and nothing
// acted on it. After the fix the same sequence returns 500, and once the grant
// has landed the redelivery claws it back to net zero.
test('a refund that OVERTOOK its grant throws so Stripe redelivers, and does not ack', async () => {
  resolvableViaLedger();
  state.granted = 0;
  for (const pending of ['quoted', 'paid']) {
    state.audits = [];
    state.adjustCalls = [];
    state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
    state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1', state: pending,
                    quotedChargeCents: 500, quotedCreditMicros: 5_000_000, currency: 'usd' };
    await expect(handleRefund(refundEvent())).rejects.toThrow(/arrived before its grant/);
    expect(state.adjustCalls, `${pending}: nothing may move`).toHaveLength(0);
    // Audited under its OWN action, so an operator can tell "we will retry this"
    // from "we gave up on this".
    expect(state.audits.map((a: any) => a.action)).toContain('billing.refund_before_grant');
    expect(state.audits.map((a: any) => a.action)).not.toContain('billing.refund_nothing_granted');
  }
});

test('an order that is already settled still acks — retrying could never change the answer', async () => {
  resolvableViaLedger();
  state.granted = 0;
  for (const settled of ['granted', 'refunded', 'canceled', 'expired']) {
    state.audits = [];
    state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
    state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1', state: settled,
                    quotedChargeCents: 500, quotedCreditMicros: 5_000_000, currency: 'usd' };
    await handleRefund(refundEvent());                       // must NOT throw
    expect(state.audits.map((a: any) => a.action),
      `${settled} must ack`).toContain('billing.refund_nothing_granted');
  }
  state.order = null;
  state.sessionList = undefined;
});

test('the webhook treats a refund-before-grant as TRANSIENT, so it becomes a 5xx', async () => {
  // isPermanent() decides 200-and-drop vs 5xx-and-retry. A new error class that
  // it does not know about would default to transient today, but that is an
  // accident of the default rather than a decision — pin it.
  const src = await Bun.file(new URL('./api/stripeWebhook.ts', import.meta.url)).text();
  expect(src).toContain("err?.name === 'GrantNotYetAppliedError'");
  const fn = src.slice(src.indexOf('function isPermanent'));
  expect(fn.slice(0, fn.indexOf('\n}\n'))).toContain('return false');
});

test('a REDELIVERY of an already-applied clawback is silent, not a "nothing granted" alarm', async () => {
  resolvableViaLedger();
  state.granted = 0;                       // fully reversed by the first delivery
  state.refundAlreadyApplied = true;
  await handleRefund(refundEvent({}, 'refund.updated', 'evt_redeliver'));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).not.toContain('billing.refund_nothing_granted');
});

test('a refund LARGER than what was granted is clamped to the granted amount', async () => {
  resolvableViaLedger();
  state.granted = 100_000_000;
  await handleRefund(refundEvent({ amount: 50_000 }));      // $500 refund request
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-100_000_000);
});

test('a partial refund SMALLER than granted passes through unclamped at its own amount', async () => {
  resolvableViaLedger();
  state.granted = 200_000_000;
  await handleRefund(refundEvent({ amount: 1234 }));
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(-12_340_000);
});

// ── ordering: refund before grant ─────────────────────────────────────────

test('an UNRESOLVABLE refund THROWS (5xx → Stripe retries) instead of acking the clawback away', async () => {
  // Nothing resolves: no ledger row, no metadata, no customer mapping.
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_orphan', customer: null, metadata: {} });
  state.piRetrieve = async (id: string) => ({ id, customer: null, metadata: {} });
  await expect(handleRefund(refundEvent({ charge: 'ch_orphan' }))).rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.unresolved_clawback');
});

test('the retry AFTER the grant lands then resolves and claws back', async () => {
  // 1st delivery: unresolvable.
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_late', customer: null, metadata: {} });
  state.piRetrieve = async (id: string) => ({ id, customer: null, metadata: {} });
  await expect(handleRefund(refundEvent({ payment_intent: 'pi_late' }))).rejects.toThrow(UnresolvedChargeError);
  // 2nd delivery: the purchase grant has landed, so the ledger now answers.
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  await handleRefund(refundEvent({ payment_intent: 'pi_late' }, 'refund.updated', 'evt_retry'));
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toBe('refund:re_1');
});

// ── the resolver ──────────────────────────────────────────────────────────

test('resolver: metadata.org_id is only a LAST-RESORT fallback', async () => {
  const r = await resolveOrgForCharge({ chargeId: null, paymentIntentId: null, metadata: { org_id: 'org_meta' }, what: 'x' });
  expect(r.orgId).toBe('org_meta');
  expect(r.via).toBe('metadata.org_id (fallback)');
});

test('resolver: the AUTHORITATIVE chain OVERRIDES a hand-typed metadata.org_id', async () => {
  // A human issuing a refund in the Stripe dashboard can type anything into
  // metadata. If it won, one typo would debit an unrelated tenant.
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: 'cus_1', metadata: {} });
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_real' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, metadata: { org_id: 'org_typo' }, what: 'x' });
  expect(r.orgId).toBe('org_real');
  expect(r.via).toBe('ledger.external_ref(pi)');
});

test('a refund whose metadata names another org still claws back from the REAL payer', async () => {
  resolvableViaLedger();
  await handleRefund(refundEvent({ metadata: { org_id: 'org_victim' } }));
  expect(state.adjustCalls[0].orgId).toBe('org_a');
});

// ── money-REMOVING events never trust a hand-typed org_id ─────────────────
// metadata.org_id is the one field a human fills in when issuing a refund from
// the Stripe dashboard. As a LAST-resort attribution for a record-only event it
// beats nothing; as the deciding vote on WHOSE credit disappears, one typo debits
// an innocent tenant with no way to notice. So for a debit it is not consulted at
// all: throw, let Stripe retry, and leave an audit row for an operator.

test('an unresolvable REFUND refuses to debit the org named in metadata — it throws instead', async () => {
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_orphan', customer: null, metadata: { org_id: 'org_typo' } });
  state.piRetrieve = async (id: string) => ({ id, customer: null, metadata: {} });
  await expect(handleRefund(refundEvent({ charge: 'ch_orphan', metadata: { org_id: 'org_typo' } })))
    .rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
  const unresolved = state.audits.find((a: any) => a.action === 'billing.unresolved_clawback');
  expect(unresolved).toBeTruthy();
  // The rejected claim is RECORDED so an operator can confirm or correct it.
  expect(unresolved.metadata.rejected_metadata_org_id).toBe('org_typo');
  expect(unresolved.metadata.rejected_charge_metadata_org_id).toBe('org_typo');
});

test('an unresolvable dispute WITHDRAWAL likewise refuses the metadata org', async () => {
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: null, customer: null, metadata: { org_id: 'org_typo' } });
  await expect(handleDisputeFundsWithdrawn(
    disputeEvent('charge.dispute.funds_withdrawn', { charge: 'ch_orphan', payment_intent: null, metadata: { org_id: 'org_typo' } }),
  )).rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
});

test('a RECORD-ONLY dispute.created still accepts the metadata fallback (no money at stake)', async () => {
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: null, customer: null, metadata: {} });
  await handleDisputeCreated(disputeEvent('charge.dispute.created', { charge: 'ch_orphan', payment_intent: null, metadata: { org_id: 'org_meta' } }));
  expect(state.adjustCalls).toHaveLength(0);
  const created = state.audits.find((a: any) => a.action === 'billing.dispute_created');
  expect(created.orgId).toBe('org_meta');
});

test('resolver: charge → PaymentIntent → ledger.external_ref', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_7', customer: 'cus_9', metadata: {} });
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_led' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_led');
  expect(r.paymentIntentId).toBe('pi_7');
  expect(r.via).toBe('ledger.external_ref(pi)');
});

test('resolver: PaymentIntent metadata is used when the ledger has nothing yet', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_8', customer: null, metadata: {} });
  state.piRetrieve = async () => ({ id: 'pi_8', customer: 'cus_2', metadata: { org_id: 'org_pi' } });
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_pi');
  expect(r.via).toBe('payment_intent.metadata.org_id');
});

test('resolver: billing_customers is the last DB fallback (1:1 with orgs)', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_9', customer: 'cus_5', metadata: {} });
  state.piRetrieve = async () => ({ id: 'pi_9', customer: 'cus_5', metadata: {} });
  state.handlers = [{ match: 'FROM billing_customers WHERE stripe_customer_id', rows: [{ org_id: 'org_cust' }] }];
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' });
  expect(r.orgId).toBe('org_cust');
  expect(r.via).toBe('billing_customers.stripe_customer_id');
});

test('resolver: a Stripe outage during resolution still THROWS Unresolved (retry), never guesses', async () => {
  state.chargeRetrieve = async () => { throw new Error('Stripe unreachable'); };
  state.piRetrieve = async () => { throw new Error('Stripe unreachable'); };
  await expect(resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: null, what: 'x' }))
    .rejects.toThrow(UnresolvedChargeError);
});

test('resolver: the order id is found even when the org was already known', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: null, metadata: { org_id: 'org_a' } });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_7', orgId: 'org_a', stripeSessionId: 'cs_1' };
  const r = await resolveOrgForCharge({ chargeId: 'ch_1', paymentIntentId: 'pi_1', metadata: { org_id: 'org_a' }, what: 'x' });
  expect(r.orderId).toBe('bo_7');
  expect(r.orgId).toBe('org_a');
});

// ── disputes ──────────────────────────────────────────────────────────────

test('dispute.created records only — NO money movement', async () => {
  resolvableViaLedger();
  await handleDisputeCreated(disputeEvent('charge.dispute.created'));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_created');
});

test('dispute.created does NOT stop the org\'s sandboxes (accounting must not make product calls)', async () => {
  resolvableViaLedger();
  await handleDisputeCreated(disputeEvent('charge.dispute.created'));
  const all = state.queries.map((q: any) => q.sql.toLowerCase()).join('\n');
  expect(all).not.toContain('update sandboxes');
  expect(all).not.toContain("state = 'stopping'");
});

test('funds_withdrawn debits with the :withdrawn key', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  const a = state.adjustCalls[0];
  expect(a.amountMicros).toBe(-50_000_000);
  expect(a.type).toBe('dispute');
  expect(a.idempotencyKey).toBe('dispute:dp_1:withdrawn');
  expect(a.externalRef).toBe('dp_1');
});

test('funds_reinstated CREDITS with the :reinstated key — a won dispute restores the credit', async () => {
  resolvableViaLedger();
  // +50 000 000 because the RECORDED WITHDRAWAL was −50 000 000 (state.withdrawnMicros),
  // not because the dispute event says 5000¢. The two happen to agree here; the
  // bonus-pack tests below drive them apart.
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated'));
  const a = state.adjustCalls[0];
  expect(a.amountMicros).toBe(+50_000_000);
  expect(a.idempotencyKey).toBe('dispute:dp_1:reinstated');
});

test('withdrawn + reinstated NET TO ZERO under two distinct keys', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated', {}, 'evt_d2'));
  const keys = state.adjustCalls.map((a: any) => a.idempotencyKey);
  expect(new Set(keys).size).toBe(2);                    // NOT collapsed by a shared key
  expect(state.adjustCalls.reduce((s: number, a: any) => s + a.amountMicros, 0)).toBe(0);
});

test('a reinstatement credits the org the WITHDRAWAL debited, not a fresh resolution', async () => {
  // The pair only nets to zero if both halves land on the same org. Re-resolving
  // from scratch could pick a different answer months later (metadata edited, a
  // customer remapped) and leave one tenant permanently short.
  state.chargeRetrieve = async (id: string) => ({ id, payment_intent: 'pi_1', customer: 'cus_other', metadata: {} });
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_other', metadata: { org_id: 'org_somewhere_else' } });
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated'));
  expect(state.adjustCalls[0].orgId).toBe('org_a');       // the withdrawal row's org
  expect(state.adjustCalls[0].amountMicros).toBe(+50_000_000);
});

test('a redelivered funds_withdrawn reuses ONE key, so it cannot claw back twice', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', {}, 'evt_first'));
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', {}, 'evt_redeliver'));
  expect(new Set(state.adjustCalls.map((a: any) => a.idempotencyKey)).size).toBe(1);
});

test('an unresolvable dispute withdrawal THROWS for retry', async () => {
  state.chargeRetrieve = async () => ({ id: 'ch_x', payment_intent: null, customer: null, metadata: {} });
  await expect(handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { charge: 'ch_x', payment_intent: null })))
    .rejects.toThrow(UnresolvedChargeError);
  expect(state.adjustCalls).toHaveLength(0);
});

test('a non-USD or nonsense dispute amount is REFUSED', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { currency: 'gbp' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_refused');
});

test('a partial dispute (amount < the charge) withdraws only that amount', async () => {
  resolvableViaLedger();
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 1500 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-15_000_000);
});

test('dispute.closed audits only and tolerates an unresolvable charge (no money at stake)', async () => {
  state.chargeRetrieve = async () => { throw new Error('gone'); };
  state.piRetrieve = async () => { throw new Error('gone'); };
  await handleDisputeClosed(disputeEvent('charge.dispute.closed', { status: 'won' }));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_closed');
});

// ── a chargeback is a clawback: same basis, same clamp as a refund ────────

test('a BONUS pack chargeback removes the FULL grant, not the disputed cash', async () => {
  // $500 disputed on a pack that granted $600. Debiting the cash left $100 of free
  // credit behind — the identical leak the refund path was fixed for.
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-600_000_000);   // not -500_000_000
  expect(state.adjustCalls[0].metadata.clawback_basis).toBe('order.quote(full)');
});

test('a PARTIAL chargeback of a bonus pack takes its proportional share of the GRANT', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 25_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-300_000_000);
});

test('a chargeback AFTER a partial refund is clamped to what the payment still has granted', async () => {
  // The refund already took half; the dispute must not remove that half again.
  resolvableWithOrder(BONUS_ORDER);
  state.gross = 600_000_000;              // originally granted
  state.granted = 300_000_000;            // net after the earlier refund's clawback
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(-300_000_000);   // not -600_000_000
});

test('a chargeback on a payment that granted NOTHING removes nothing, and audits', async () => {
  resolvableViaLedger();
  state.granted = 0;
  state.withdrawalRecorded = false;       // first delivery: nothing withdrawn yet
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_nothing_granted');
});

test('a REDELIVERED withdrawal of an already-reversed payment is silent, not a "nothing granted" alarm', async () => {
  resolvableViaLedger();
  state.granted = 0;                      // fully reversed by the first delivery
  state.withdrawalRecorded = true;        // the withdrawal row exists → redelivery
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', {}, 'evt_redeliver'));
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).not.toContain('billing.dispute_nothing_granted');
});

test('the chargeback row records BOTH names of the payment, so a later refund can see it', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  const m = state.adjustCalls[0].metadata;
  expect(m.payment_intent).toBe('pi_1');
  expect(m.checkout_session).toBe('cs_1');
});

// ── the reinstatement REPLAYS the withdrawal; it never recomputes ─────────

test('a reinstatement credits the WITHDRAWAL row\'s magnitude, not the disputed cash', async () => {
  // The whole reason this was hard: the withdrawal is credit-denominated now, so a
  // reinstatement that re-derived from d.amount (5000¢ → 50 000 000µ$) would give
  // back a sixth less than it took and the pair would never net to zero.
  resolvableViaLedger();
  state.withdrawnMicros = -600_000_000;
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated', { amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(+600_000_000);
  expect(state.adjustCalls[0].metadata.reinstate_basis).toBe('dispute.withdrawal_row');
});

test('a reinstatement replays a CLAMPED withdrawal exactly, not the full basis', async () => {
  // The withdrawal was clamped to what was left of the grant. Reinstating the
  // unclamped basis would hand the customer credit that never left.
  resolvableWithOrder(BONUS_ORDER);
  state.withdrawnMicros = -300_000_000;
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated', { amount: 50_000 }));
  expect(state.adjustCalls[0].amountMicros).toBe(+300_000_000);
});

test('withdrawn + reinstated NET TO ZERO for a BONUS pack too', async () => {
  resolvableWithOrder(BONUS_ORDER);
  state.granted = 600_000_000;
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn', { amount: 50_000 }));
  // What the withdrawal actually wrote is what the reinstatement will read back.
  state.withdrawnMicros = state.adjustCalls[0].amountMicros;
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated', { amount: 50_000 }, 'evt_d2'));
  expect(state.adjustCalls.reduce((s: number, a: any) => s + a.amountMicros, 0)).toBe(0);
  expect(new Set(state.adjustCalls.map((a: any) => a.idempotencyKey)).size).toBe(2);
});

test('a reinstatement ahead of its withdrawal is retried without minting credit', async () => {
  // The payment still holds credit a withdrawal would take, so the withdrawal is
  // in flight: 5xx makes Stripe redeliver after it lands (acking lost it). A
  // payment with nothing left to take is still acked as a no-op (int suite).
  resolvableViaLedger();
  state.withdrawalRecorded = false;
  await expect(handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated'))).rejects.toThrow(/before its withdrawal/);
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.dispute_reinstate_unmatched');
});

test('a reinstatement still credits when attribution fails — the withdrawal row is enough', async () => {
  // Stripe unreachable months later must not block a won dispute's money.
  state.chargeRetrieve = async () => { throw new Error('Stripe unreachable'); };
  state.piRetrieve = async () => { throw new Error('Stripe unreachable'); };
  state.withdrawnMicros = -600_000_000;
  await handleDisputeFundsReinstated(disputeEvent('charge.dispute.funds_reinstated'));
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].orgId).toBe('org_a');
  expect(state.adjustCalls[0].amountMicros).toBe(+600_000_000);
  // The identity is carried forward off the withdrawal row, not re-derived.
  expect(state.adjustCalls[0].metadata.payment_intent).toBe('pi_1');
});

test('a resolved dispute marks the order disputed', async () => {
  state.handlers = [{ match: 'FROM credit_ledger WHERE external_ref', rows: [{ org_id: 'org_a' }] }];
  state.chargeRetrieve = async () => ({ id: 'ch_1', payment_intent: 'pi_1', customer: null, metadata: {} });
  state.sessionList = async () => ({ data: [{ id: 'cs_1' }] });
  state.order = { id: 'bo_1', orgId: 'org_a', stripeSessionId: 'cs_1' };
  await handleDisputeFundsWithdrawn(disputeEvent('charge.dispute.funds_withdrawn'));
  expect(state.markCalls).toEqual([['bo_1', 'disputed']]);
});
