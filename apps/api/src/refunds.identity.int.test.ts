// Refund identity + clawback arithmetic, against a REAL Postgres.
//
// WHY THIS FILE EXISTS. src/refunds.test.ts mocks the `grantedMicrosFor`
// aggregate — it hands the clamp whatever number the test wants. That is exactly
// how a P0 shipped: the production SQL matched `external_ref = <pi_…>` while the
// webhook filed purchase grants under the CHECKOUT SESSION id (`cs_…`). The two
// never compare equal, so the sum came back 0, the clamp read that as "this
// payment granted nothing", and a refunded customer kept every purchased credit
// while their money went back. Every mocked test passed throughout, and a live
// test passed too — because it refunded a TOP-UP, the one path that really does
// file under `pi_…`.
//
// So: no mocked ledger here. Real rows, written by the real webhook grant path,
// read back by the real clamp. The only stub is the Stripe SDK, which cannot be
// reached from a test.
//
// What is pinned:
//   • a purchase grant is filed under the PaymentIntent, and a refund finds it;
//   • a BONUS pack ($500 → $600) loses its WHOLE grant to a full refund and
//     exactly half to a half refund — the cash amount is not the clawback;
//   • a legacy row still carrying a `cs_` external_ref is reconcilable, with and
//     without a surviving billing_orders row;
//   • a top-up refund (`pi_` ref, 1:1) is unchanged;
//   • a second refund of an already-reversed payment takes nothing more.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/refunds.identity.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

// ── Stripe stub (the ONLY mock in this file) ──────────────────────────────
// Shaped like the real objects the refund path reads: the charge carries the PI,
// the customer, its own captured amount, and checkout.sessions.list is how a PI
// is walked back to the session that wrapped it.
const stripeState: {
  charge: (id: string) => any;
  sessionsFor: (pi: string) => any[];
} = {
  charge: (id) => ({ id, payment_intent: null, customer: null, metadata: {} }),
  sessionsFor: () => [],
};

mock.module('./stripe', () => ({
  getStripe: () => ({
    refunds: { retrieve: async (id: string) => ({ id }) },
    charges: { retrieve: async (id: string) => stripeState.charge(id) },
    paymentIntents: { retrieve: async (id: string) => ({ id, customer: null, metadata: {} }) },
    checkout: {
      sessions: {
        list: async (a: any) => ({ data: stripeState.sessionsFor(a?.payment_intent) }),
        retrieve: async (id: string) => ({ id, payment_intent: null }),
      },
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
  billingConfigured: () => true,
}));

const { handleRefund, grantedMicrosFor } = await import('./refunds');
const { grantFromCheckoutSession } = await import('./api/stripeWebhook');
const { applyCreditAdjustment } = await import('./credits');
const { createOrder, attachSession } = await import('./billingOrders');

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

const auditActions = async (org: string): Promise<string[]> => {
  const rows = await pg!`SELECT action FROM audit_events WHERE org_id = ${org}`;
  return rows.map((r: any) => r.action);
};

/**
 * Grant a purchase through the ACTUAL webhook code path, so the ledger row's
 * external_ref is whatever production would really write — the whole point of
 * this file. Returns the ids the refund will later have to reconcile through.
 */
async function purchase(org: string, opts: { chargeCents: number; creditMicros: number }) {
  const sessionId = uid('cs');
  const piId = uid('pi');
  const eventId = uid('evt');
  const order = await createOrder({
    orgId: org, packId: 'test-pack',
    quotedChargeCents: opts.chargeCents, quotedCreditMicros: opts.creditMicros,
  });
  await attachSession(order.id, sessionId);
  await grantFromCheckoutSession({
    id: eventId,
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
  return { sessionId, piId, orderId: order.id, eventId };
}

/** Point the Stripe stub at one payment: charge → PI → session. */
function stripeSees(opts: { piId: string; sessionId?: string | null; chargeCents?: number | null }) {
  stripeState.charge = (id: string) => ({
    id, payment_intent: opts.piId, customer: null, metadata: {},
    ...(opts.chargeCents ? { amount: opts.chargeCents, currency: 'usd' } : {}),
  });
  stripeState.sessionsFor = (pi: string) =>
    (opts.sessionId && pi === opts.piId ? [{ id: opts.sessionId }] : []);
}

/** A succeeded refund of `cents` against `piId`. */
const refund = (piId: string, cents: number, refundId = uid('re')) => ({
  id: uid('evt'),
  type: 'refund.created',
  data: {
    object: {
      id: refundId, status: 'succeeded', amount: cents, currency: 'usd',
      charge: uid('ch'), payment_intent: piId, reason: 'requested_by_customer',
    },
  },
});

// ── the P0: a purchase refund must claw something back at all ─────────────

dbTest('a purchase grant is filed under the PaymentIntent, and a full refund reverses ALL of it', async () => {
  const org = await newOrg();
  const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });

  // The identity fix itself: the grant is reachable by the id a refund carries.
  const grant = (await pg!`SELECT amount_micros, type, external_ref, metadata
                            FROM credit_ledger WHERE org_id = ${org} AND type = 'purchase'
                              AND idempotency_key = ${`purchase:checkout:${sessionId}`}`)[0] ?? null;
  expect(grant.external_ref).toBe(piId);
  expect(grant.metadata.checkout_session).toBe(sessionId);
  expect(Number(grant.amount_micros)).toBe(600_000_000);
  expect(await balance(org)).toBe(600_000_000);

  // The REAL aggregate, over REAL rows — the assertion the mocked suite cannot make.
  expect(await grantedMicrosFor({ orgId: org, paymentIntentId: piId, sessionId, orderId }))
    .toEqual({ net: 600_000_000, gross: 600_000_000 });

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));

  // $500 back in cash revokes the whole $600 grant — bonus included.
  const claw = await ledgerRow(org, `refund:${reId}`);
  expect(Number(claw.amount_micros)).toBe(-600_000_000);
  expect(claw.type).toBe('refund');
  expect(claw.metadata.clawback_basis).toBe('order.quote(full)');
  expect(await balance(org)).toBe(0);
});

dbTest('a HALF refund of a bonus pack revokes half the GRANT (30000000µ$), not half the cash', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });
  expect(await balance(org)).toBe(60_000_000);

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 25_000, reId));

  const claw = await ledgerRow(org, `refund:${reId}`);
  expect(Number(claw.amount_micros)).toBe(-30_000_000);   // not -25_000_000 (the cash)
  expect(await balance(org)).toBe(30_000_000);
});

dbTest('the bonus pack from the brief: 50000¢ / 60000000µ$ — full refund removes 60000000µ$', async () => {
  const org = await newOrg();
  const { sessionId, piId } = await purchase(org, { chargeCents: 50_000, creditMicros: 60_000_000 });

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-60_000_000);
  expect(await balance(org)).toBe(0);
});

dbTest('a SECOND refund of an already-reversed payment takes nothing more', async () => {
  const org = await newOrg();
  const { sessionId, piId, orderId } = await purchase(org, { chargeCents: 50_000, creditMicros: 600_000_000 });
  stripeSees({ piId, sessionId, chargeCents: 50_000 });

  await handleRefund(refund(piId, 50_000));
  expect(await balance(org)).toBe(0);

  // The clawback is visible to the next lookup because it carries the payment in
  // its metadata — without that, this second refund would reverse the grant twice.
  expect(await grantedMicrosFor({ orgId: org, paymentIntentId: piId, sessionId, orderId }))
    .toEqual({ net: 0, gross: 600_000_000 });

  const second = uid('re');
  await handleRefund(refund(piId, 50_000, second));
  expect(await ledgerRow(org, `refund:${second}`)).toBeNull();
  expect(await balance(org)).toBe(0);
  expect(await auditActions(org)).toContain('billing.refund_nothing_granted');
});

// ── legacy rows: external_ref is a cs_… written by an earlier deploy ──────

dbTest('a LEGACY cs_ ledger row is still reconcilable through session → billing_orders', async () => {
  const org = await newOrg();
  const sessionId = uid('cs');
  const piId = uid('pi');
  const order = await createOrder({
    orgId: org, packId: 'legacy-pack',
    quotedChargeCents: 50_000, quotedCreditMicros: 600_000_000,
  });
  await attachSession(order.id, sessionId);

  // Exactly what the OLD webhook wrote: keyed on the session, no payment_intent
  // anywhere on the row.
  await applyCreditAdjustment({
    orgId: org, amountMicros: 600_000_000, type: 'purchase',
    idempotencyKey: `evt:${uid('evt')}`,
    externalRef: sessionId,
    description: 'Credit purchase', actorType: 'stripe',
    metadata: { checkout_session: sessionId, order_id: order.id, pack_id: 'legacy-pack' },
  });
  expect(await balance(org)).toBe(600_000_000);

  // The pre-fix behaviour, made explicit: by PI alone this payment looks empty.
  expect((await grantedMicrosFor({ orgId: org, paymentIntentId: piId })).net).toBe(0);

  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-600_000_000);
  expect(await balance(org)).toBe(0);
});

dbTest('a LEGACY cs_ row with NO surviving order still resolves through session → ledger', async () => {
  const org = await newOrg();
  const sessionId = uid('cs');
  const piId = uid('pi');
  await applyCreditAdjustment({
    orgId: org, amountMicros: 600_000_000, type: 'purchase',
    idempotencyKey: `evt:${uid('evt')}`,
    externalRef: sessionId,
    description: 'Credit purchase', actorType: 'stripe',
    metadata: { checkout_session: sessionId, legacy_metadata_grant: true },
  });

  // No billing_orders row at all, so the org comes from the ledger and the
  // exchange rate from what the charge actually captured.
  stripeSees({ piId, sessionId, chargeCents: 50_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));

  const claw = await ledgerRow(org, `refund:${reId}`);
  expect(Number(claw.amount_micros)).toBe(-600_000_000);
  expect(claw.metadata.clawback_basis).toBe('charge.amount(full)');
  expect(await balance(org)).toBe(0);
});

// ── the path that always worked, and must keep working ───────────────────

dbTest('a TOP-UP refund (pi_ external_ref, 1:1) is unchanged', async () => {
  const org = await newOrg();
  const piId = uid('pi');
  await applyCreditAdjustment({
    orgId: org, amountMicros: 30_000_000, type: 'topup',
    idempotencyKey: `topup:${uid('tua')}`,
    externalRef: piId,
    description: 'Auto top-up', actorType: 'stripe',
    metadata: { topup_attempt_id: uid('tua'), payment_intent: piId, charge_cents: 3_000 },
  });
  expect(await balance(org)).toBe(30_000_000);

  // A top-up has no Checkout Session — the PI is the whole identity.
  stripeSees({ piId, sessionId: null, chargeCents: 3_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 3_000, reId));

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-30_000_000);
  expect(await balance(org)).toBe(0);
});

dbTest('a PARTIAL top-up refund still claws back only its own portion', async () => {
  const org = await newOrg();
  const piId = uid('pi');
  await applyCreditAdjustment({
    orgId: org, amountMicros: 30_000_000, type: 'topup',
    idempotencyKey: `topup:${uid('tua')}`,
    externalRef: piId,
    description: 'Auto top-up', actorType: 'stripe',
    metadata: { payment_intent: piId, charge_cents: 3_000 },
  });

  stripeSees({ piId, sessionId: null, chargeCents: 3_000 });
  const reId = uid('re');
  await handleRefund(refund(piId, 1_000, reId));

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-10_000_000);
  expect(await balance(org)).toBe(20_000_000);
});

// ── the clamp still holds against real rows ──────────────────────────────

dbTest('a refund larger than the remaining grant is clamped, never driving the balance below the reversal', async () => {
  const org = await newOrg();
  const piId = uid('pi');
  await applyCreditAdjustment({
    orgId: org, amountMicros: 10_000_000, type: 'topup',
    idempotencyKey: `topup:${uid('tua')}`,
    externalRef: piId, description: 'Auto top-up', actorType: 'stripe',
    metadata: { payment_intent: piId },
  });

  // Stripe could not really refund more than it captured; the guard is against a
  // corrupted amount, a replayed old event, or an operator mistake.
  stripeSees({ piId, sessionId: null, chargeCents: null });
  const reId = uid('re');
  await handleRefund(refund(piId, 50_000, reId));

  expect(Number((await ledgerRow(org, `refund:${reId}`)).amount_micros)).toBe(-10_000_000);
  expect(await balance(org)).toBe(0);
});

dbTest('one org\'s refund never reaches another org\'s identically-shaped payment', async () => {
  const a = await newOrg();
  const b = await newOrg();
  const pa = await purchase(a, { chargeCents: 50_000, creditMicros: 600_000_000 });
  const pb = await purchase(b, { chargeCents: 50_000, creditMicros: 600_000_000 });

  stripeSees({ piId: pa.piId, sessionId: pa.sessionId, chargeCents: 50_000 });
  await handleRefund(refund(pa.piId, 50_000));

  expect(await balance(a)).toBe(0);
  expect(await balance(b)).toBe(600_000_000);
  expect((await grantedMicrosFor({ orgId: b, paymentIntentId: pb.piId, sessionId: pb.sessionId, orderId: pb.orderId })).net)
    .toBe(600_000_000);
});
