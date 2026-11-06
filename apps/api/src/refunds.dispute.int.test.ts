// Chargebacks against a REAL Postgres — the clawback arithmetic and the netting
// invariant, over rows the real webhook grant path wrote.
//
// WHY THIS FILE EXISTS. A dispute is a refund that the customer routed through
// their bank, and for a long time it was not treated as one: `funds_withdrawn`
// debited `dispute.amount × 10 000` flat. On a $500 pack that granted $600 that
// withdrew $500 and left $100 of free credit behind — the exact leak the refund
// path was fixed for, still open on the other door. Unclamped, it also stacked on
// top of an earlier partial refund and removed the same credit twice.
//
// Making the withdrawal credit-denominated is the easy half. The hard half is that
// `funds_reinstated` must give back EXACTLY what the withdrawal took: the moment
// the withdrawal is ratio-derived and clamped, a reinstatement that recomputes
// from the disputed cash (or from the grant as it stands NOW) over- or
// under-credits a customer who WON their dispute. So the reinstatement replays the
// recorded `dispute:<id>:withdrawn` ledger row and nothing else, and the tests
// below assert the pair sums to 0 by reading the real rows back.
//
// Mocked aggregates are what hid the original refund bug (src/refunds.test.ts
// hands the clamp whatever number the test wants), so nothing about the ledger is
// mocked here. The only stub is the Stripe SDK, which a test cannot reach.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/refunds.dispute.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import { Hono } from 'hono';
import Stripe from 'stripe';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

// ── Stripe stub (the ONLY mock in this file) ──────────────────────────────
const stripeState: {
  charge: (id: string) => any;
  pi: (id: string) => any;
  sessionsFor: (pi: string) => any[];
  refund: (id: string) => any;
} = {
  // No status: handleRefund then falls back to the event snapshot.
  refund: (id) => ({ id }),
  charge: (id) => ({ id, payment_intent: null, customer: null, metadata: {} }),
  pi: (id) => ({ id, customer: null, metadata: {} }),
  sessionsFor: () => [],
};

mock.module('./stripe', () => ({
  getStripe: () => ({
    refunds: { retrieve: async (id: string) => stripeState.refund(id) },
    charges: { retrieve: async (id: string) => stripeState.charge(id) },
    paymentIntents: { retrieve: async (id: string) => stripeState.pi(id) },
    checkout: {
      sessions: {
        list: async (a: any) => ({ data: stripeState.sessionsFor(a?.payment_intent) }),
        retrieve: async (id: string) => ({ id, payment_intent: null }),
      },
    },
    webhooks: {
      constructEventAsync: async (payload: any, signature: string, secret: string) =>
        new Stripe('sk_test_fixture').webhooks.constructEventAsync(
          payload, signature, secret, undefined, Stripe.createSubtleCryptoProvider()),
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
  billingConfigured: () => true,
}));

const {
  handleRefund, handleDisputeFundsWithdrawn, handleDisputeFundsReinstated, grantedMicrosFor, handleDisputeCreated,
} = await import('./refunds');
const { suspendAutoTopup } = await import('./credits');
const { grantFromCheckoutSession } = await import('./api/stripeWebhook');
const { stripeWebhookHandler } = await import('./api/stripeWebhook');
const { createOrder, attachSession } = await import('./billingOrders');
const { applyCreditAdjustment } = await import('./credits');

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
// Unique per run so a re-run never collides with rows a previous run left behind.
const RUN = `${process.pid}${Date.now().toString(36)}`;
let seq = 0;
const uid = (p: string) => `${p}_${RUN}_${seq++}`;

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
});

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) {
    // audit_events.org_id is a real FK and cleanupOrg does not cover it; the code
    // under test writes rows there, so this suite owns their removal.
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

async function newOrg(): Promise<string> {
  const org = await makeOrg(pg!);
  ORGS.push(org);
  return org;
}

const balance = async (org: string): Promise<number> => {
  const [row] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
  return row ? Number(row.balance_micros) : 0;
};

const ledgerRow = async (org: string, key: string): Promise<any> => {
  const [row] = await pg!`SELECT amount_micros, type, external_ref, metadata
                            FROM credit_ledger WHERE org_id = ${org} AND idempotency_key = ${key}`;
  return row ?? null;
};

/** Every ledger row of a type, so "exactly one row" is assertable. */
const rowsOfType = async (org: string, type: string): Promise<any[]> =>
  (await pg!`SELECT amount_micros, idempotency_key FROM credit_ledger
              WHERE org_id = ${org} AND type = ${type} ORDER BY created_at, idempotency_key`) as any[];

/** The sum of every ledger row for an org — the balance, recomputed from history. */
const ledgerSum = async (org: string): Promise<number> => {
  const [row] = await pg!`SELECT COALESCE(SUM(amount_micros), 0) AS s FROM credit_ledger WHERE org_id = ${org}`;
  return Number(row.s);
};

const auditActions = async (org: string): Promise<string[]> => {
  const rows = await pg!`SELECT action FROM audit_events WHERE org_id = ${org}`;
  return rows.map((r: any) => r.action);
};

/**
 * Grant a purchase through the ACTUAL webhook code path, so the ledger row's
 * external_ref is whatever production would really write.
 */
async function purchase(org: string, opts: { chargeCents: number; creditMicros: number }) {
  const sessionId = uid('cs');
  const piId = uid('pi');
  const order = await createOrder({
    orgId: org, packId: 'test-pack',
    quotedChargeCents: opts.chargeCents, quotedCreditMicros: opts.creditMicros,
  });
  await attachSession(order.id, sessionId);
  await grantFromCheckoutSession({
    id: uid('evt'),
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId, mode: 'payment', payment_status: 'paid',
        amount_total: opts.chargeCents, currency: 'usd',
        payment_intent: piId,
        metadata: { org_id: org, order_id: order.id },
      },
    },
  });
  return { sessionId, piId, orderId: order.id };
}

async function grantOrderEvent(org: string, orderId: string, sessionId: string, piId: string, eventId: string) {
  await grantFromCheckoutSession({
    id: eventId, type: 'checkout.session.completed', data: { object: {
      id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 500,
      currency: 'usd', payment_intent: piId, metadata: { org_id: org, order_id: orderId },
    } },
  });
}

/** Point the Stripe stub at one payment: charge → PI → session. */
function stripeSees(opts: { piId: string; sessionId?: string | null; chargeCents?: number | null; piOrgId?: string | null }) {
  stripeState.charge = (id: string) => ({
    id, payment_intent: opts.piId, customer: null, metadata: {},
    ...(opts.chargeCents ? { amount: opts.chargeCents, currency: 'usd' } : {}),
  });
  stripeState.pi = (id: string) => ({
    id, customer: null,
    metadata: opts.piOrgId ? { org_id: opts.piOrgId } : {},
  });
  stripeState.sessionsFor = (pi: string) =>
    (opts.sessionId && pi === opts.piId ? [{ id: opts.sessionId }] : []);
}

const dispute = (type: string, piId: string, cents: number, disputeId: string) => ({
  id: uid('evt'), type,
  data: {
    object: {
      id: disputeId, amount: cents, currency: 'usd',
      charge: uid('ch'), payment_intent: piId, reason: 'fraudulent', status: 'needs_response',
    },
  },
});

const withdrawn = (piId: string, cents: number, id: string) =>
  dispute('charge.dispute.funds_withdrawn', piId, cents, id);
const reinstated = (piId: string, cents: number, id: string) =>
  dispute('charge.dispute.funds_reinstated', piId, cents, id);

/** A succeeded refund of `cents` against `piId`. */
const refund = (piId: string, cents: number, refundId: string) => ({
  id: uid('evt'),
  type: 'refund.created',
  data: {
    object: {
      id: refundId, status: 'succeeded', amount: cents, currency: 'usd',
      charge: uid('ch'), payment_intent: piId, reason: 'requested_by_customer',
    },
  },
});

const signedApp = (() => {
  const app = new Hono();
  app.post('/stripe', (c) => stripeWebhookHandler(c));
  return app;
})();

async function signed(event: any): Promise<Response> {
  const body = JSON.stringify(event);
  const signature = await Stripe.webhooks.generateTestHeaderStringAsync({
    payload: body, secret: 'whsec_test', cryptoProvider: Stripe.createSubtleCryptoProvider(),
  });
  return signedApp.request('/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': signature },
    body,
  });
}

dbTest('distinct paid Stripe events for one order grant once, sequentially and concurrently', async () => {
  const org = await newOrg();
  const run = async (concurrent: boolean) => {
    const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
    const sessionId = uid('cs'); const piId = uid('pi');
    await attachSession(order.id, sessionId);
    if (concurrent) {
      await Promise.all([
        grantOrderEvent(org, order.id, sessionId, piId, uid('evt')),
        grantOrderEvent(org, order.id, sessionId, piId, uid('evt')),
      ]);
    } else {
      await grantOrderEvent(org, order.id, sessionId, piId, uid('evt'));
      await grantOrderEvent(org, order.id, sessionId, piId, uid('evt'));
    }
    expect(Number((await pg!`SELECT count(*) AS n FROM credit_ledger
                              WHERE org_id = ${org} AND type = 'purchase' AND metadata->>'order_id' = ${order.id}`)[0].n))
      .toBe(1);
  };
  await run(false);
  await run(true);
});

dbTest('distinct events replaying one legacy checkout grant once', async () => {
  const org = await newOrg();
  const sessionId = uid('cs'); const piId = uid('pi');
  const event = (id: string) => grantFromCheckoutSession({ id, type: 'checkout.session.completed', data: { object: {
    id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 500, currency: 'usd', payment_intent: piId,
    metadata: { org_id: org, credit_micros: '5000000', pack_id: 'legacy' },
  } } });
  await event(uid('evt'));
  await event(uid('evt'));
  expect(Number((await pg!`SELECT count(*) AS n FROM credit_ledger
                            WHERE org_id = ${org} AND type = 'purchase' AND metadata->>'checkout_session' = ${sessionId}`)[0].n))
    .toBe(1);
});

dbTest('a historical PRECHANGE session grant is found by session metadata and never duplicated', async () => {
  const org = await newOrg();
  const order = await createOrder({ orgId: org, packId: 'legacy-pack', quotedChargeCents: 500, quotedCreditMicros: 6_000_000 });
  const sessionId = uid('cs'); const piId = uid('pi');
  await attachSession(order.id, sessionId);
  await applyCreditAdjustment({
    orgId: org, amountMicros: 6_000_000, type: 'purchase', cashDeltaCents: 500,
    idempotencyKey: `evt:${uid('historical')}`, stripeEventId: uid('oldstripe'),
    externalRef: sessionId,
    metadata: { checkout_session: sessionId, payment_intent: piId, order_id: order.id },
    actorType: 'stripe', description: 'Historical purchase',
  });
  const event = { id: uid('evt'), type: 'checkout.session.completed', data: { object: {
    id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 500, currency: 'usd',
    payment_intent: piId, metadata: { org_id: org, order_id: order.id },
  } } };
  const response = await signed(event);
  expect(response.status).toBe(200);
  const [counts] = await pg!`SELECT count(*)::int AS n, COALESCE(sum(cash_delta_cents), 0)::int AS cash
    FROM credit_ledger WHERE org_id = ${org} AND type = 'purchase'`;
  expect(Number(counts.n)).toBe(1);
  expect(Number(counts.cash)).toBe(500);
  expect(await balance(org)).toBe(6_000_000);
});

dbTest('a late distinct paid checkout event cannot regrant after a full or partial refund', async () => {
  for (const refundCents of [50_000, 25_000]) {
    const org = await newOrg();
    const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
    stripeSees({ piId, sessionId, chargeCents: 50_000 });
    const refundId = uid('re');
    expect((await signed(refund(piId, refundCents, refundId))).status).toBe(200);
    const late = { id: uid('evt'), type: 'checkout.session.completed', data: { object: {
      id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 50_000, currency: 'usd',
      payment_intent: piId, metadata: { org_id: org, order_id: orderId },
    } } };
    expect((await signed(late)).status).toBe(200);
    const [row] = await pg!`SELECT count(*)::int AS n, COALESCE(sum(amount_micros), 0)::bigint AS s
      FROM credit_ledger WHERE org_id = ${org} AND type = 'purchase'`;
    expect(Number(row.n)).toBe(1);
    expect(Number(row.s)).toBe(60_000_000);
    expect(await balance(org)).toBe(refundCents === 50_000 ? 0 : 30_000_000);
  }
});

dbTest('signed reinstatement ahead of its withdrawal is retried; the withdrawal and redelivery restore exactly once', async () => {
  const org = await newOrg();
  const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');
  const reinstate = reinstated(piId, 50_000, dpId);
  // 5xx: the payment still holds credit a withdrawal would take, so Stripe must
  // redeliver this after the withdrawal lands (acking it lost the reinstatement).
  expect((await signed(reinstate)).status).toBe(500);
  expect(await balance(org)).toBe(60_000_000);
  expect((await signed(withdrawn(piId, 50_000, dpId))).status).toBe(200);
  expect(await balance(org)).toBe(0);
  expect((await signed(reinstate)).status).toBe(200);
  expect((await signed(reinstate)).status).toBe(200);
  expect(await balance(org)).toBe(60_000_000);
  const [rows] = await pg!`SELECT count(*)::int AS n, COALESCE(sum(amount_micros), 0)::bigint AS s
    FROM credit_ledger WHERE org_id = ${org} AND metadata->>'dispute' = ${dpId}`;
  expect(Number(rows.n)).toBe(2);
  expect(Number(rows.s)).toBe(0);
  expect(orderId).toBeTruthy();
});

dbTest('signed duplicate and reordered dispute deliveries converge after an explicit reinstatement redelivery', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');
  const [withdrawA, withdrawB, reinstate] = await Promise.all([
    signed(withdrawn(piId, 50_000, dpId)),
    signed(withdrawn(piId, 50_000, dpId)),
    signed(reinstated(piId, 50_000, dpId)),
  ]);
  expect([200, 500]).toContain(withdrawA.status);
  expect([200, 500]).toContain(withdrawB.status);
  expect([200, 500]).toContain(reinstate.status);
  expect([withdrawA.status, withdrawB.status].filter((s) => s === 200).length).toBeGreaterThan(0);
  // An unmatched reinstatement is acknowledged today, so it does NOT cause an
  // automatic Stripe retry. This explicit later delivery proves the safe manual
  // recovery path, while keeping the pre-existing out-of-order delivery gap
  // visible for the durable dispute-journal follow-up.
  expect((await signed(reinstated(piId, 50_000, dpId))).status).toBe(200);
  expect(await balance(org)).toBe(60_000_000);
  const [rows] = await pg!`SELECT count(*)::int AS n, COALESCE(sum(amount_micros), 0)::bigint AS s
    FROM credit_ledger WHERE org_id = ${org} AND metadata->>'dispute' = ${dpId}`;
  expect(Number(rows.n)).toBe(2);
  expect(Number(rows.s)).toBe(0);
});

dbTest('signed distinct checkout event types deduplicate cash sequentially and concurrently', async () => {
  for (const concurrent of [false, true]) {
    const org = await newOrg();
    const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
    const sessionId = uid('cs'); const piId = uid('pi');
    await attachSession(order.id, sessionId);
    const event = (type: string, id: string) => ({ id, type, data: { object: {
      id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 500, currency: 'usd',
      payment_intent: piId, metadata: { org_id: org, order_id: order.id },
    } } });
    if (concurrent) {
      await Promise.all([
        signed(event('checkout.session.completed', uid('evt'))),
        signed(event('checkout.session.async_payment_succeeded', uid('evt'))),
      ]);
    } else {
      await signed(event('checkout.session.completed', uid('evt')));
      await signed(event('checkout.session.async_payment_succeeded', uid('evt')));
    }
    const [row] = await pg!`SELECT count(*)::int AS n, COALESCE(sum(amount_micros), 0)::bigint AS credits,
      COALESCE(sum(cash_delta_cents), 0)::int AS cash FROM credit_ledger
      WHERE org_id = ${org} AND type = 'purchase'`;
    expect(Number(row.n)).toBe(1);
    expect(Number(row.credits)).toBe(5_000_000);
    expect(Number(row.cash)).toBe(500);
  }
});

dbTest('zero-clamped and permanently refused withdrawals never poison a later reinstatement', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const refundId = uid('re');
  await handleRefund(refund(piId, 50_000, refundId));
  const dpId = uid('dp');
  expect((await signed(withdrawn(piId, 50_000, dpId))).status).toBe(200);
  // audit_events is retained, not an accounting journal. The reinstatement must
  // remain acknowledgeable after the zero-withdrawal marker is pruned.
  await pg!`DELETE FROM audit_events WHERE resource_id = ${dpId}`;
  expect((await signed(reinstated(piId, 50_000, dpId))).status).toBe(200);
  expect((await signed(reinstated(piId, 50_000, dpId))).status).toBe(200);
  expect(await balance(org)).toBe(0);
  expect(await ledgerRow(org, `dispute:${dpId}:reinstated`)).toBeNull();

  // Unsupported currency is terminal at withdrawal time and writes no ledger
  // row. A later USD reinstatement is equally a no-op; it must not retry forever
  // merely because the terminal outcome has no durable ledger record.
  const refusedId = uid('dp');
  const refused = withdrawn(piId, 50_000, refusedId);
  refused.data.object.currency = 'eur';
  expect((await signed(refused)).status).toBe(200);
  expect((await signed(reinstated(piId, 50_000, refusedId))).status).toBe(200);
  expect((await signed(reinstated(piId, 50_000, refusedId))).status).toBe(200);
  expect(await ledgerRow(org, `dispute:${refusedId}:reinstated`)).toBeNull();
});

// ── the leak: a chargeback is denominated in CREDIT ───────────────────────

dbTest('the bonus pack from the brief: a 50000¢ chargeback on a 60000000µ$ grant removes ALL 60000000µ$', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  expect(await balance(org)).toBe(60_000_000);

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));

  const row = await ledgerRow(org, `dispute:${dpId}:withdrawn`);
  expect(Number(row.amount_micros)).toBe(-60_000_000);      // NOT -50_000_000 (the cash)
  expect(row.type).toBe('dispute');
  expect(row.metadata.clawback_basis).toBe('order.quote(full)');
  expect(await balance(org)).toBe(0);
});

dbTest('and that same dispute, reinstated, credits back EXACTLY 60000000µ$ — the pair nets to 0', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');

  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  expect(await balance(org)).toBe(0);

  // The event still says 50 000¢. A reinstatement that believed it would return
  // 50 000 000µ$ and leave the customer 10 000 000µ$ short of where they started.
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));

  const back = await ledgerRow(org, `dispute:${dpId}:reinstated`);
  expect(Number(back.amount_micros)).toBe(+60_000_000);
  expect(back.metadata.reinstate_basis).toBe('dispute.withdrawal_row');
  expect(Number(back.metadata.withdrawn_micros)).toBe(-60_000_000);
  // Filed under the SAME payment as the withdrawal it reverses — carried off the
  // withdrawal row, not re-derived from Stripe — so the payment's net grant is
  // restored and a later refund of it still has something to claw back.
  expect(back.metadata.payment_intent).toBe(piId);
  expect(back.metadata.checkout_session).toBe(sessionId);

  // The invariant, read back off the real rows: the two halves sum to zero, under
  // two distinct keys, and the org is exactly where it started.
  const disputes = await rowsOfType(org, 'dispute');
  expect(disputes).toHaveLength(2);
  expect(new Set(disputes.map((r) => r.idempotency_key)).size).toBe(2);
  expect(disputes.reduce((s, r) => s + Number(r.amount_micros), 0)).toBe(0);
  expect(await balance(org)).toBe(60_000_000);
  expect(await ledgerSum(org)).toBe(60_000_000);
});

dbTest('a HALF chargeback of a bonus pack takes half the GRANT, not half the cash', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 25_000, dpId));

  expect(Number((await ledgerRow(org, `dispute:${dpId}:withdrawn`)).amount_micros)).toBe(-300_000_000);
  expect(await balance(org)).toBe(300_000_000);

  // Half was taken, so half is what comes back.
  await handleDisputeFundsReinstated(reinstated(piId, 25_000, dpId));
  expect(Number((await ledgerRow(org, `dispute:${dpId}:reinstated`)).amount_micros)).toBe(+300_000_000);
  expect(await balance(org)).toBe(600_000_000);
});

// ── the clamp: a dispute after a refund cannot remove the same credit twice ─

dbTest('a PARTIAL REFUND then a full chargeback removes the grant ONCE, never twice', async () => {
  const org = await newOrg();
  const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });

  // Half the money already went back as a refund: 300 000 000µ$ of the grant is gone.
  await handleRefund(refund(piId, 25_000, uid('re')));
  expect(await balance(org)).toBe(300_000_000);

  // The bank then pulls the WHOLE charge. Unclamped this took the full 600 000 000µ$
  // basis and drove the org 300 000 000µ$ negative for credit it never held — with
  // enforcement on, that stops their sandboxes.
  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));

  expect(Number((await ledgerRow(org, `dispute:${dpId}:withdrawn`)).amount_micros)).toBe(-300_000_000);
  expect(await balance(org)).toBe(0);
  // Total removed == total granted. Not a microdollar more.
  expect((await grantedMicrosFor({ orgId: org, paymentIntentId: piId, sessionId, orderId })))
    .toEqual({ net: 0, gross: 600_000_000 });
});

dbTest('a chargeback then a refund of the same payment likewise stops at the grant', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });

  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 25_000, dpId));   // −300 000 000
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));                     // basis 600M, clamped to 300M

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-300_000_000);
  expect(await balance(org)).toBe(0);
});

// ── redelivery ────────────────────────────────────────────────────────────

dbTest('a REDELIVERED funds_withdrawn debits exactly once', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');

  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));   // Stripe retry
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));   // and again

  const rows = await rowsOfType(org, 'dispute');
  expect(rows).toHaveLength(1);
  expect(Number(rows[0].amount_micros)).toBe(-600_000_000);
  expect(await balance(org)).toBe(0);
  // The redelivery is a no-op, not a "this payment granted nothing" alarm.
  expect(await auditActions(org)).not.toContain('billing.dispute_nothing_granted');
});

dbTest('a REDELIVERED funds_reinstated credits exactly once', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');

  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));

  expect(await rowsOfType(org, 'dispute')).toHaveLength(2);
  expect(await balance(org)).toBe(600_000_000);
});

dbTest('withdrawn → reinstated → withdrawn still nets correctly', async () => {
  const org = await newOrg();
  const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');

  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  expect(await balance(org)).toBe(0);
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));
  expect(await balance(org)).toBe(600_000_000);

  // The reinstatement restored the payment's NET grant, so this late redelivery of
  // the withdrawal is once again a legitimate-looking 600 000 000µ$ clawback — and
  // is stopped by the idempotency key alone. Both defences are load-bearing.
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  expect(await balance(org)).toBe(600_000_000);
  expect(await rowsOfType(org, 'dispute')).toHaveLength(2);
  expect(await ledgerSum(org)).toBe(600_000_000);

  // And a genuinely NEW dispute on the same payment can still take what is there,
  // exactly once — the reinstatement did not double the payment's grant.
  const dp2 = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dp2));
  expect(Number((await ledgerRow(org, `dispute:${dp2}:withdrawn`)).amount_micros)).toBe(-600_000_000);
  expect(await balance(org)).toBe(0);
  expect((await grantedMicrosFor({ orgId: org, paymentIntentId: piId, sessionId, orderId })).net).toBe(0);
});

dbTest('after a won dispute, a LATER refund of the same payment can still claw back the grant', async () => {
  // The reinstatement has to file under the payment's identity, not just under the
  // dispute: if it did not, this refund would find a net-zero payment and take
  // nothing while the customer keeps both the credit and their money.
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');

  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));

  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));
  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-600_000_000);
  expect(await balance(org)).toBe(0);
});

// ── nothing granted, nothing taken ────────────────────────────────────────

dbTest('a chargeback on a payment that granted NOTHING removes nothing, and audits', async () => {
  const org = await newOrg();
  // Attributable (the PaymentIntent we authored names the org) but no grant was
  // ever filed against it — an int4-ceiling casualty, a failed grant, a stray PI.
  const piId = uid('pi');
  stripeSees({ piId, sessionId: null, chargeCents: 50_000, piOrgId: org });

  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));

  expect(await ledgerRow(org, `dispute:${dpId}:withdrawn`)).toBeNull();
  expect(await balance(org)).toBe(0);
  expect(await auditActions(org)).toContain('billing.dispute_nothing_granted');

  // …and the reinstatement of that non-withdrawal mints nothing either.
  await handleDisputeFundsReinstated(reinstated(piId, 50_000, dpId));
  expect(await ledgerRow(org, `dispute:${dpId}:reinstated`)).toBeNull();
  expect(await balance(org)).toBe(0);
  expect(await ledgerSum(org)).toBe(0);
});

dbTest('a chargeback on an ALREADY fully refunded payment takes nothing more', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });

  await handleRefund(refund(piId, 50_000, uid('re')));
  expect(await balance(org)).toBe(0);

  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(piId, 50_000, dpId));
  expect(await ledgerRow(org, `dispute:${dpId}:withdrawn`)).toBeNull();
  expect(await balance(org)).toBe(0);
});

// ── tenancy ───────────────────────────────────────────────────────────────

dbTest('one org\'s chargeback never reaches another org\'s identically-shaped payment', async () => {
  const a = await newOrg();
  const b = await newOrg();
  const pa = await purchase(a, { chargeCents: 50_000, creditMicros: 600_000_000 });
  await purchase(b, { chargeCents: 50_000, creditMicros: 600_000_000 });

  stripeSees({ piId: pa.piId, sessionId: pa.sessionId, chargeCents: 50_000 });
  const dpId = uid('dp');
  await handleDisputeFundsWithdrawn(withdrawn(pa.piId, 50_000, dpId));
  await handleDisputeFundsReinstated(reinstated(pa.piId, 50_000, dpId));

  expect(await balance(a)).toBe(600_000_000);
  expect(await balance(b)).toBe(600_000_000);
  expect(await rowsOfType(b, 'dispute')).toHaveLength(0);
});

dbTest('a refund that later FAILS gives its clawback back once, and a stale succeeded cannot take it again', async () => {
  const org = await newOrg();
  const { piId, sessionId } = await purchase(org, { chargeCents: 500, creditMicros: 5_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 500 });
  const reId = uid('re');
  stripeState.refund = (id) => ({ id, status: 'succeeded' });
  await handleRefund(refund(piId, 500, reId));
  expect(await balance(org)).toBe(0);

  // Stripe now reports the refund failed (a closed card): the money never left.
  stripeState.refund = (id) => ({ id, status: 'failed', failure_reason: 'expired_or_canceled_card' });
  const failed = (type: string) => ({ ...refund(piId, 500, reId), type,
    data: { object: { ...refund(piId, 500, reId).data.object, status: 'failed' } } });
  await Promise.all([handleRefund(failed('refund.updated')), handleRefund(failed('refund.failed'))]);
  await handleRefund(failed('refund.failed'));
  expect(await balance(org)).toBe(5_000_000);
  expect((await ledgerRow(org, `refund_reversal:${reId}`))?.amount_micros).toBe('5000000');

  // An older 'succeeded' delivered after the failure is a stale snapshot.
  await handleRefund(refund(piId, 500, reId));
  expect(await balance(org)).toBe(5_000_000);
  expect(await ledgerSum(org)).toBe(5_000_000);
  stripeState.refund = (id) => ({ id });
});

dbTest('a succeeded handler that read Stripe before a concurrent failure finished cannot claw the refund back', async () => {
  const org = await newOrg();
  const { piId, sessionId } = await purchase(org, { chargeCents: 500, creditMicros: 5_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 500 });
  const reId = uid('re');

  // The 'succeeded' handler reads Stripe while the refund still reads succeeded,
  // then stalls. The refund fails, and the 'failed' handler runs to completion.
  let status = 'succeeded';
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let firstRead = true;
  stripeState.refund = (id) => {
    const seen = { id, status, failure_reason: 'expired_or_canceled_card' };
    if (!firstRead) return seen;
    firstRead = false;
    return gate.then(() => seen);
  };
  const stale = handleRefund(refund(piId, 500, reId));
  await Bun.sleep(20);
  status = 'failed';
  const failedEvt = { ...refund(piId, 500, reId), type: 'refund.failed',
    data: { object: { ...refund(piId, 500, reId).data.object, status: 'failed' } } };
  const failed = handleRefund(failedEvt);
  await Promise.race([failed, Bun.sleep(300)]);
  release();
  await Promise.all([stale, failed]);

  // The refund failed: the customer got no money back, so keeps the credit.
  expect(await balance(org)).toBe(5_000_000);
  expect(await ledgerSum(org)).toBe(5_000_000);
  stripeState.refund = (id) => ({ id });
});

dbTest('a dispute puts auto top-up on a hold that a later decline does not downgrade', async () => {
  const org = await newOrg();
  const { piId, sessionId } = await purchase(org, { chargeCents: 500, creditMicros: 5_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 500 });
  const du = uid('du');
  await handleDisputeCreated(dispute('charge.dispute.created', piId, 500, du));
  const reason = async () => (await pg!`SELECT auto_topup_suspended_reason AS r FROM credit_accounts WHERE org_id = ${org}`)[0]?.r;
  expect(await reason()).toBe(`dispute: ${du}`);
  await suspendAutoTopup(org, 'card declined (insufficient_funds)');
  expect(await reason()).toBe(`dispute: ${du}`);
});

dbTest('a chargeback that overtakes its purchase grant is retried, not dropped', async () => {
  const org = await newOrg();
  const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
  const sessionId = uid('cs'); const piId = uid('pi'); const du = uid('du');
  await attachSession(order.id, sessionId);
  stripeSees({ piId, sessionId, chargeCents: 500 });
  // The grant has not landed yet: acking would let it land unopposed later.
  await expect(handleDisputeFundsWithdrawn(withdrawn(piId, 500, du))).rejects.toThrow();
  await grantOrderEvent(org, order.id, sessionId, piId, uid('evt'));
  await handleDisputeFundsWithdrawn(withdrawn(piId, 500, du));   // Stripe's retry
  expect(await balance(org)).toBe(0);
});

dbTest('a grant that can no longer arrive does not hold a chargeback in a retry loop forever', async () => {
  const org = await newOrg();
  const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
  const sessionId = uid('cs'); const piId = uid('pi'); const du = uid('du');
  await attachSession(order.id, sessionId);
  // Paid, never granted, and past Stripe's ~72h redelivery ladder: the grant
  // event is never coming back.
  await pg!`UPDATE billing_orders SET state = 'paid', updated_at = now() - interval '5 days' WHERE id = ${order.id}`;
  stripeSees({ piId, sessionId, chargeCents: 500 });
  await expect(handleDisputeFundsWithdrawn(withdrawn(piId, 500, du))).resolves.toBeUndefined();
  expect(await balance(org)).toBe(0);                       // nothing was granted, nothing clawed
});

dbTest('a mismatched order is HELD for an operator, and the operator refund closes it out', async () => {
  const org = await newOrg();
  const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
  const sessionId = uid('cs'); const piId = uid('pi');
  await attachSession(order.id, sessionId);
  await grantFromCheckoutSession({ id: uid('evt'), type: 'checkout.session.completed', data: { object: {
    id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 999, currency: 'usd',
    payment_intent: piId, metadata: { org_id: org, order_id: order.id } } } });
  const state = async () => ((await pg!`SELECT state FROM billing_orders WHERE id = ${order.id}`) as any[])[0].state;
  expect(await state()).toBe('held');
  stripeSees({ piId, sessionId, chargeCents: 999 });
  stripeState.refund = (id) => ({ id, status: 'succeeded' });
  await handleRefund(refund(piId, 999, uid('re')));
  expect(await state()).toBe('refunded');
  stripeState.refund = (id) => ({ id });
});

dbTest('a won dispute reported before its withdrawal still nets to zero', async () => {
  const org = await newOrg();
  const { piId, sessionId } = await purchase(org, { chargeCents: 500, creditMicros: 5_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 500 });
  const du = uid('du');
  // Reinstated first: acking it as unmatched left the customer short for good.
  await expect(handleDisputeFundsReinstated(reinstated(piId, 500, du))).rejects.toThrow();
  await handleDisputeFundsWithdrawn(withdrawn(piId, 500, du));
  await handleDisputeFundsReinstated(reinstated(piId, 500, du)); // Stripe's retry
  expect(await balance(org)).toBe(5_000_000);
});

dbTest('a refund and a chargeback racing on one payment never claw more than it granted', async () => {
  for (let i = 0; i < 12; i++) {
    const org = await newOrg();
    const { piId, sessionId } = await purchase(org, { chargeCents: 1000, creditMicros: 10_000_000 });
    stripeSees({ piId, sessionId, chargeCents: 1000 });
    stripeState.refund = (id) => ({ id, status: 'succeeded' });
    await Promise.allSettled([
      handleRefund(refund(piId, 400, uid('re'))),
      handleDisputeFundsWithdrawn(withdrawn(piId, 1000, uid('du'))),
    ]);
    stripeState.refund = (id) => ({ id });
    expect(await balance(org)).toBeGreaterThanOrEqual(0);
    expect(await ledgerSum(org)).toBeGreaterThanOrEqual(0);
  }
});

dbTest('refunding a purchase whose grant was refused (amount mismatch) settles, not a 72h retry loop', async () => {
  const org = await newOrg();
  const order = await createOrder({ orgId: org, packId: 'test-pack', quotedChargeCents: 500, quotedCreditMicros: 5_000_000 });
  const sessionId = uid('cs'); const piId = uid('pi');
  await attachSession(order.id, sessionId);
  // Paid 999¢ against a 500¢ quote: the grant is refused and nothing is credited.
  await grantFromCheckoutSession({ id: uid('evt'), type: 'checkout.session.completed', data: { object: {
    id: sessionId, mode: 'payment', payment_status: 'paid', amount_total: 999, currency: 'usd',
    payment_intent: piId, metadata: { org_id: org, order_id: order.id } } } });
  expect(await balance(org)).toBe(0);
  stripeSees({ piId, sessionId, chargeCents: 999 });
  stripeState.refund = (id) => ({ id, status: 'succeeded' });
  // The operator refunds the stiffed customer: must settle, not throw forever.
  await expect(handleRefund(refund(piId, 999, uid('re')))).resolves.toBeUndefined();
  expect(await balance(org)).toBe(0);
  stripeState.refund = (id) => ({ id });
});
