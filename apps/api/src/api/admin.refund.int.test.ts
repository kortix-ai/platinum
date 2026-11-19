// Operator-issued refunds, end to end, against a REAL Postgres.
//
// The only stub is the Stripe SDK, which cannot be reached from a test. Every
// other layer is the production one: the Hono route, the claim table's UNIQUE,
// the real handleRefund() clawback, the real credit_ledger and credit_accounts.
// That is deliberate — the guarantees this endpoint sells are all guarantees
// about STATE (a claim row that already exists, a ledger key already burnt, a
// balance that already moved), and a mocked DB asserts none of them.
//
// What is pinned:
//   • a non-admin credential cannot reach any of it;
//   • the refundable ceiling comes from STRIPE, not from our own subtraction —
//     over-refunding is refused even when our ledger says there is room;
//   • the SAME idempotency key twice issues exactly ONE Stripe refund, and the
//     second call reports applied:false instead of a second clawback;
//   • the key reaches Stripe as ITS idempotency key (the layer that stops a
//     retry after a lost response);
//   • a succeeded refund lands the credit clawback INLINE via the shared
//     handleRefund path, so the endpoint does not depend on webhook delivery;
//   • a Stripe failure marks the claim 'failed' and never moves the ledger;
//   • the consequences panel reports the auto-top-up re-charge risk, and the
//     suspend flag actually trips the breaker.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/api/admin.refund.int.test.ts

import { expect, beforeAll, afterAll, beforeEach, mock } from 'bun:test';
import { Hono } from 'hono';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from '../test/integration';
import { makeOrg, cleanupOrg } from '../test/factories';

// ── Stripe stub ───────────────────────────────────────────────────────────
// Shaped like the real objects the refund path reads. `refundsCreated` is the
// assertion surface for the property that matters most: how many refunds were
// actually issued, and with what idempotency key.
const stripeState = {
  amountReceived: 50_000,
  amountRefunded: 0,
  createThrows: null as null | { message: string; code?: string; type?: string; statusCode?: number },
  refundStatus: 'succeeded' as string,
  refundsCreated: [] as Array<{ params: any; options: any }>,
  // Stripe's own idempotency behaviour: the same key returns the ORIGINAL
  // refund instead of creating a second one. Modelled here because the endpoint
  // depends on it as its second line of defence.
  byKey: new Map<string, any>(),
  // Every refund Stripe holds, keyed by PaymentIntent — what refunds.list sees.
  // The resume path reads this to answer "did my stalled attempt actually go
  // through?", so it has to reflect what create() did.
  byPi: new Map<string, any[]>(),
  // Set to simulate Stripe being unreadable during a resume: the code must
  // REFUSE to re-drive rather than risk a duplicate refund.
  listThrows: null as null | string,
  // Runs after Stripe has created the refund and before the response reaches
  // us: where a webhook that outruns the create response is modelled.
  onCreate: null as null | ((refund: any) => Promise<void>),
};

let refundSeq = 0;

mock.module('../stripe', () => ({
  getStripe: () => ({
    paymentIntents: {
      retrieve: async (id: string) => ({
        id, status: 'succeeded', currency: 'usd',
        amount: stripeState.amountReceived,
        amount_received: stripeState.amountReceived,
        customer: null, metadata: {},
        latest_charge: {
          id: 'ch_' + id, amount: stripeState.amountReceived,
          amount_captured: stripeState.amountReceived,
          amount_refunded: stripeState.amountRefunded,
          currency: 'usd', disputed: false, payment_intent: id, customer: null, metadata: {},
        },
      }),
    },
    charges: {
      retrieve: async (id: string) => ({
        id, payment_intent: String(id).replace(/^ch_/, ''), customer: null, metadata: {},
        amount: stripeState.amountReceived, amount_captured: stripeState.amountReceived, currency: 'usd',
      }),
    },
    checkout: { sessions: { list: async () => ({ data: [] }), retrieve: async (id: string) => ({ id }) } },
    refunds: {
      // No status: handleRefund falls back to the event snapshot.
      retrieve: async (id: string) => ({ id }), // no status
      list: async (a: any) => {
        if (stripeState.listThrows) throw new Error(stripeState.listThrows);
        return { data: stripeState.byPi.get(a?.payment_intent) ?? [] };
      },
      create: async (params: any, options: any) => {
        if (stripeState.createThrows) {
          const e: any = new Error(stripeState.createThrows.message);
          e.code = stripeState.createThrows.code ?? 'card_error';
          // `type` and `statusCode` are what the SDK actually carries, and what
          // decides refusal-vs-indeterminate. Default to a definitive refusal so
          // pre-existing cases keep their old meaning.
          e.type = stripeState.createThrows.type ?? 'invalid_request_error';
          if (stripeState.createThrows.statusCode != null) e.statusCode = stripeState.createThrows.statusCode;
          throw e;
        }
        const key = options?.idempotencyKey;
        // Stripe replays, it does not re-create.
        if (key && stripeState.byKey.has(key)) return stripeState.byKey.get(key);
        stripeState.refundsCreated.push({ params, options });
        const refund = {
          id: `re_test_${++refundSeq}`,
          status: stripeState.refundStatus,
          amount: params.amount,
          currency: 'usd',
          charge: 'ch_' + params.payment_intent,
          payment_intent: params.payment_intent,
          reason: params.reason ?? null,
          metadata: params.metadata ?? {},
        };
        if (key) stripeState.byKey.set(key, refund);
        const held = stripeState.byPi.get(params.payment_intent) ?? [];
        held.push(refund);
        stripeState.byPi.set(params.payment_intent, held);
        stripeState.amountRefunded += params.amount;
        if (stripeState.onCreate) await stripeState.onCreate(refund);
        return refund;
      },
    },
  }),
  stripeWebhookSecret: () => 'whsec_test',
  billingConfigured: () => true,
}));

const { paymentsAdminRoute } = await import('./paymentsAdmin');

let pg: ReturnType<typeof postgres> | null = null;
const ORGS: string[] = [];
const RUN = `${process.pid}${Date.now().toString(36)}`;
let seq = 0;
const uid = (p: string) => `${p}_${RUN}_${seq++}`;

/** The app under test, with a pluggable auth identity. */
const appAs = (auth: any) => {
  const app = new Hono();
  app.use('*', async (c: any, next: any) => { c.set('auth', auth); await next(); });
  app.route('/internal/admin', paymentsAdminRoute);
  return app;
};
const admin = appAs({ role: 'admin', userId: 'usr_admin_test' });

const post = async (app: any, path: string, body: any) =>
  app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

beforeAll(async () => { if (DB_READY) pg = intPg(); });

afterAll(async () => {
  if (!pg) return;
  for (const org of ORGS) {
    await pg`DELETE FROM audit_events WHERE org_id = ${org}`;
    await cleanupOrg(pg, org);
  }
  await pg.end();
});

beforeEach(() => {
  stripeState.amountReceived = 50_000;
  stripeState.amountRefunded = 0;
  stripeState.createThrows = null;
  stripeState.refundStatus = 'succeeded';
  stripeState.refundsCreated = [];
  stripeState.byKey.clear();
  stripeState.byPi.clear();
  stripeState.listThrows = null;
  stripeState.onCreate = null;
});

/** An org holding one $500 purchase that granted $600 of credit. */
async function seedPurchase(opts: { cashCents?: number; creditMicros?: number } = {}) {
  const org = await makeOrg(pg!);
  ORGS.push(org);
  const pi = uid('pi_adm');
  const cash = opts.cashCents ?? 50_000;
  const credit = opts.creditMicros ?? 600_000_000;
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${org}, ${credit}, now())`;
  await pg!`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type, description,
                               idempotency_key, external_ref, cash_delta_cents, metadata, created_at)
    VALUES (${uid('cl')}, ${org}, ${credit}, ${credit}, 'purchase', 'Credit purchase',
            ${uid('evt')}, ${pi}, ${cash}, ${pg!.json({ payment_intent: pi })}, now())`;
  return { org, pi, cash, credit };
}

const balance = async (org: string): Promise<number> => {
  const [row] = await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`;
  return row ? Number(row.balance_micros) : 0;
};

const requests = async (pi: string): Promise<any[]> =>
  pg!`SELECT * FROM billing_refund_requests WHERE payment_intent_id = ${pi} ORDER BY created_at`;

// ── authorization ─────────────────────────────────────────────────────────

dbTest('a non-admin credential cannot list, read, or refund', async () => {
  const { pi } = await seedPurchase();
  for (const auth of [{ role: 'host' }, { role: 'user', userId: 'usr_x' }, {}]) {
    const app = appAs(auth);
    expect((await app.request('/internal/admin/payments')).status).toBe(403);
    expect((await app.request(`/internal/admin/payments/${pi}`)).status).toBe(403);
    const r = await post(app, `/internal/admin/payments/${pi}/refund`,
      { reason: 'test', idempotency_key: 'k1' });
    expect(r.status).toBe(403);
  }
  // Nothing was claimed on any of those rejected calls.
  expect((await requests(pi)).length).toBe(0);
});

// ── validation ────────────────────────────────────────────────────────────

dbTest('a refund without a reason or without a key is refused before Stripe', async () => {
  const { pi } = await seedPurchase();
  const noReason = await post(admin, `/internal/admin/payments/${pi}/refund`, { idempotency_key: 'k' });
  expect(noReason.status).toBe(400);
  const noKey = await post(admin, `/internal/admin/payments/${pi}/refund`, { reason: 'duplicate charge' });
  expect(noKey.status).toBe(400);
  expect((await noKey.json() as any).error).toContain('idempotency_key is required');
  // The whole point of validating first: no Stripe call, no claim row.
  expect(stripeState.refundsCreated.length).toBe(0);
  expect((await requests(pi)).length).toBe(0);
});

dbTest('a payment we never recorded is refused with a pointer to the dashboard', async () => {
  const r = await post(admin, '/internal/admin/payments/pi_never_seen/refund',
    { reason: 'support request', idempotency_key: 'k' });
  expect(r.status).toBe(404);
  const body = await r.json() as any;
  expect(body.code).toBe('payment_not_found');
  expect(body.error).toContain('Stripe dashboard');
});

dbTest('the refundable ceiling comes from STRIPE, not from our ledger', async () => {
  const { pi } = await seedPurchase();
  // Our ledger says $500 was collected and nothing clawed back. Stripe says $450
  // of it is already refunded — a dashboard refund whose webhook never landed.
  // Trusting our own subtraction here is how you refund the same money twice.
  stripeState.amountRefunded = 45_000;
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'support request', idempotency_key: 'over' });
  expect(r.status).toBe(409);
  const body = await r.json() as any;
  expect(body.code).toBe('amount_exceeds_refundable');
  expect(body.error).toContain('5000');            // 50000 − 45000 still refundable
  expect(stripeState.refundsCreated.length).toBe(0);
});

dbTest('a payment with nothing left to refund is refused, not silently zero-refunded', async () => {
  const { pi } = await seedPurchase();
  stripeState.amountRefunded = 50_000;
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'support request', idempotency_key: 'exhausted' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('nothing_refundable');
  expect(stripeState.refundsCreated.length).toBe(0);
});

// ── the happy path, all the way into the ledger ───────────────────────────

dbTest('a full refund claws the WHOLE grant back — bonus included — via the shared handler', async () => {
  const { org, pi } = await seedPurchase();          // $500 cash → $600 credit
  expect(await balance(org)).toBe(600_000_000);

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'customer asked to cancel', stripe_reason: 'requested_by_customer', idempotency_key: 'full-1' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.applied).toBe(true);
  expect(body.state).toBe('succeeded');
  expect(body.amount_cents).toBe(50_000);            // omitted amount == everything refundable
  expect(body.clawback.applied).toBe(true);
  expect(body.clawback.error).toBeNull();

  // THE assertion. The refund returned $500 of CASH; the ledger holds CREDIT, and
  // the bonus pack means those are different quantities. Reversing the cash would
  // leave $100 of free credit behind.
  expect(await balance(org)).toBe(0);
  const [claw] = await pg!`SELECT amount_micros, type, cash_delta_cents FROM credit_ledger
                            WHERE org_id = ${org} AND type = 'refund'`;
  expect(Number(claw.amount_micros)).toBe(-600_000_000);
  expect(Number(claw.cash_delta_cents)).toBe(-50_000);

  // The claim row records the outcome, not just the intent.
  const [req] = await requests(pi);
  expect(req.state).toBe('succeeded');
  expect(req.stripe_refund_id).toBe(body.refund_id);
  expect(req.reason).toBe('customer asked to cancel');
  expect(req.stripe_reason).toBe('requested_by_customer');
});

dbTest('a partial refund takes only its proportional share of the grant', async () => {
  const { org, pi } = await seedPurchase();          // $500 → $600
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 250, reason: 'half back', idempotency_key: 'half-1' });
  expect(r.status).toBe(200);
  // Half the cash reverses half the CREDIT, not half the cash.
  expect(await balance(org)).toBe(300_000_000);
  expect((await r.json() as any).amount_cents).toBe(25_000);
});

// ── idempotency, the property this endpoint is built around ───────────────

dbTest('the same key twice issues exactly ONE refund and one clawback', async () => {
  const { org, pi } = await seedPurchase();
  const body = { amount_usd: 100, reason: 'double-click', idempotency_key: 'dup-1' };

  const first = await post(admin, `/internal/admin/payments/${pi}/refund`, body);
  expect(first.status).toBe(200);
  expect((await first.json() as any).applied).toBe(true);
  const afterFirst = await balance(org);

  const second = await post(admin, `/internal/admin/payments/${pi}/refund`, body);
  expect(second.status).toBe(200);
  const b2 = await second.json() as any;
  // applied:false means the claim row already existed — this call did NOT reach
  // Stripe and did NOT move the ledger.
  expect(b2.applied).toBe(false);
  // "already ISSUED", not "already requested": a claim that was requested but
  // never issued is now a resumable case, so the two must not share wording.
  expect(b2.message).toContain('already issued');
  expect(b2.resumed).toBeUndefined();

  expect(stripeState.refundsCreated.length).toBe(1);
  expect((await requests(pi)).length).toBe(1);
  expect(await balance(org)).toBe(afterFirst);
});

dbTest('the key reaches Stripe as ITS idempotency key, namespaced per payment', async () => {
  const { pi } = await seedPurchase();
  await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 10, reason: 'key check', idempotency_key: 'abc' });
  const call = stripeState.refundsCreated[0];
  // Namespaced by PAYMENT: the same raw key against a different charge must be a
  // different refund, not a collision that silently no-ops the second one.
  expect(call.options.idempotencyKey).toBe(`refund:${pi}:abc`);
  expect(call.params.payment_intent).toBe(pi);
});

dbTest('an Idempotency-Key header is accepted and beats the body field', async () => {
  const { pi } = await seedPurchase();
  const r = await admin.request(`/internal/admin/payments/${pi}/refund`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'Idempotency-Key': 'from-header' },
    body: JSON.stringify({ amount_usd: 10, reason: 'header key', idempotency_key: 'from-body' }),
  });
  expect(r.status).toBe(200);
  expect(stripeState.refundsCreated[0].options.idempotencyKey).toBe(`refund:${pi}:from-header`);
});

// ── the crash window: a claim written, then the process died ──────────────
//
// The claim row is written BEFORE the Stripe call — that ordering is what stops
// two operators racing into two real refunds. It also opens a window: if the
// process dies in it, the row sits 'pending' with no refund id, and from the row
// alone there is no way to tell whether Stripe was never called, answered into a
// dropped connection, or answered fine before we could record it. Those three
// differ by whether the CUSTOMER HAS THEIR MONEY, so the retry must ask Stripe
// rather than guess.

/** A claim row exactly as a process that died before the Stripe call left it. */
async function stallClaim(org: string, pi: string, key: string, amountCents = 10_000) {
  const id = 'rr_stall_' + Math.random().toString(36).slice(2, 10);
  await pg!`INSERT INTO billing_refund_requests
      (id, org_id, payment_intent_id, amount_cents, currency, state, reason,
       stripe_reason, idempotency_key, actor_id, actor_type, created_at, updated_at)
    VALUES (${id}, ${org}, ${pi}, ${amountCents}, 'usd', 'pending', 'stalled attempt',
            'requested_by_customer', ${`refund:${pi}:${key}`}, 'usr_admin_test', 'admin', now(), now())`;
  return id;
}

dbTest('a claim that never reached Stripe is RESUMED, not reported as done', async () => {
  const { org, pi } = await seedPurchase();
  const stalled = await stallClaim(org, pi, 'stalled-1');

  // Stripe holds nothing for this payment: the first attempt died before the
  // call. The old behaviour returned "already requested — no second refund was
  // issued", which left the customer unrefunded while telling the operator it
  // was handled, and the row permanently blocked the refund it existed to guard.
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'retry after crash', idempotency_key: 'stalled-1' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.applied).toBe(true);
  expect(body.resumed).toBe(true);
  expect(body.state).toBe('succeeded');
  expect(body.clawback.applied).toBe(true);

  // Exactly ONE refund exists, and it finished the ORIGINAL claim row rather
  // than opening a second one.
  expect(stripeState.refundsCreated.length).toBe(1);
  const rows = await requests(pi);
  expect(rows.length).toBe(1);
  expect(rows[0].id).toBe(stalled);
  expect(rows[0].state).toBe('succeeded');
  expect(rows[0].stripe_refund_id).toBe(body.refund_id);
  // The credit moved: $100 of a $500/$600 pack is $120 of credit.
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
});

dbTest('a claim whose refund DID reach Stripe is adopted, never duplicated', async () => {
  const { org, pi } = await seedPurchase();
  const stalled = await stallClaim(org, pi, 'stalled-2');
  // The first attempt reached Stripe and the answer was lost on the way back.
  // Stripe therefore already holds a refund stamped with our request id.
  stripeState.byPi.set(pi, [{
    id: 're_already_there', status: 'succeeded', amount: 10_000, currency: 'usd',
    charge: 'ch_' + pi, payment_intent: pi, reason: 'requested_by_customer',
    metadata: { platinum_request_id: stalled },
  }]);

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'retry after crash', idempotency_key: 'stalled-2' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.resumed).toBe(true);
  expect(body.refund_id).toBe('re_already_there');
  // THE assertion. Adoption is what keeps this safe once Stripe's ~24h
  // idempotency-key window has closed: re-driving the create then would issue a
  // SECOND real refund, which is the exact failure the claim row exists to stop.
  expect(stripeState.refundsCreated.length).toBe(0);
  // …and the clawback for the money that really did move now lands.
  expect(body.clawback.applied).toBe(true);
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
  expect((await requests(pi))[0].state).toBe('succeeded');
});

dbTest('a resume REFUSES to re-drive when Stripe cannot be read', async () => {
  const { org, pi } = await seedPurchase();
  await stallClaim(org, pi, 'stalled-3');
  stripeState.listThrows = 'connection reset';

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'retry during outage', idempotency_key: 'stalled-3' });
  // Guessing here means either stranding the customer or double-refunding them.
  expect(r.status).toBe(502);
  expect((await r.json() as any).code).toBe('stripe_unavailable');
  expect(stripeState.refundsCreated.length).toBe(0);
  expect(await balance(org)).toBe(600_000_000);
  expect((await requests(pi))[0].state).toBe('pending');   // still resumable
});

dbTest('a resume replays the ORIGINAL terms, not the retry caller’s', async () => {
  const { org, pi } = await seedPurchase();
  await stallClaim(org, pi, 'stalled-4', 25_000);          // the claim was for $250

  // The retry asks for $10. One idempotency key must always mean one refund, so
  // the stored claim wins — otherwise the same key would name two different
  // refunds depending on who retried.
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 10, reason: 'different amount on retry', idempotency_key: 'stalled-4' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.amount_cents).toBe(25_000);
  expect(stripeState.refundsCreated[0].params.amount).toBe(25_000);
});

dbTest('a FAILED attempt says to use a new key instead of silently doing nothing', async () => {
  const { pi } = await seedPurchase();
  stripeState.createThrows = { message: 'insufficient funds', code: 'balance_insufficient' };
  const first = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'will fail', idempotency_key: 'failed-retry' });
  expect(first.status).toBe(502);

  // Retrying under the SAME key cannot work — Stripe replays the original
  // response for a key it has seen — so the operator is told to mint a new one
  // rather than being left clicking a button that can never succeed.
  stripeState.createThrows = null;
  const second = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'will fail', idempotency_key: 'failed-retry' });
  expect(second.status).toBe(200);
  const body = await second.json() as any;
  expect(body.applied).toBe(false);
  expect(body.state).toBe('failed');
  expect(body.message).toContain('NEW idempotency key');
  expect(stripeState.refundsCreated.length).toBe(0);
});

dbTest('a settled webhook closes out a request row left PENDING on a slow rail', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.refundStatus = 'pending';
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'slow rail', idempotency_key: 'slowrail-1' });
  const body = await r.json() as any;
  expect(body.state).toBe('pending');
  expect((await requests(pi))[0].state).toBe('pending');
  expect(await balance(org)).toBe(600_000_000);            // no money moved yet

  // Hours later Stripe settles it and sends refund.updated. Before this fix the
  // clawback landed but the request row read 'pending' forever, so the panel
  // showed an in-flight refund that had already completed.
  const { handleRefund } = await import('../refunds');
  await handleRefund({
    id: 'evt_slowrail', type: 'refund.updated',
    data: { object: { ...stripeState.byKey.get(`refund:${pi}:slowrail-1`), status: 'succeeded' } },
  });
  expect((await requests(pi))[0].state).toBe('succeeded');
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
});

dbTest('a settle webhook that beats the create response still closes the request row', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.refundStatus = 'pending';
  const { handleRefund } = await import('../refunds');
  // The refund settles at Stripe and its webhook lands while our create call is
  // still in flight, so the row has no stripe_refund_id yet.
  stripeState.onCreate = async (refund: any) => {
    await handleRefund({ id: 'evt_early', type: 'refund.updated', data: { object: { ...refund, status: 'succeeded' } } });
  };
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'webhook first', idempotency_key: 'early-1' });
  expect(r.status).toBe(200);
  const [row] = await requests(pi);
  // Found by platinum_request_id, and the create response's 'pending' did not
  // un-settle it afterwards.
  expect(row.state).toBe('succeeded');
  expect(row.stripe_refund_id).toBe(stripeState.byKey.get(`refund:${pi}:early-1`).id);
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
});

dbTest('a webhook-FAILED refund stops the row reading as in-flight', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.refundStatus = 'pending';
  await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'rail rejects it later', idempotency_key: 'slowrail-2' });

  const { handleRefund } = await import('../refunds');
  await handleRefund({
    id: 'evt_slowfail', type: 'refund.updated',
    data: { object: { ...stripeState.byKey.get(`refund:${pi}:slowrail-2`), status: 'failed', failure_reason: 'expired_or_canceled_card' } },
  });
  const [row] = await requests(pi);
  expect(row.state).toBe('failed');
  expect(row.failure_message).toBe('expired_or_canceled_card');
  // A refund the customer never received must never be clawed back from them.
  expect(await balance(org)).toBe(600_000_000);
});

// ── a throw is not a rejection ────────────────────────────────────────────
//
// If Stripe DECIDED (bad amount, dead card, already refunded) no refund exists
// and the claim is genuinely dead. If the call merely failed to COMPLETE
// (connection reset, timeout, 5xx, 429) Stripe may well have created the refund
// before the answer was lost. Marking that second case 'failed' makes the row
// terminal, which makes it unresumable, which sends the operator to "retry with
// a NEW key" — and a new key against a refund that DID land issues a second real
// one. The classification is what stands between a blip and a double refund.

const INDETERMINATE = [
  { label: 'connection error', throws: { message: 'socket hang up', code: 'ECONNRESET', type: 'api_connection_error' } },
  { label: 'Stripe 5xx',       throws: { message: 'internal error', code: 'api_error', type: 'api_error', statusCode: 500 } },
  { label: 'rate limit',       throws: { message: 'too many requests', code: 'rate_limit', type: 'rate_limit_error', statusCode: 429 } },
  { label: 'unclassifiable',   throws: { message: 'boom', code: 'weird', type: 'something_new' } },
];

for (const c of INDETERMINATE) {
  dbTest(`a ${c.label} leaves the claim RESUMABLE, never terminal`, async () => {
    const { org, pi } = await seedPurchase();
    stripeState.createThrows = c.throws as any;

    const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
      { amount_usd: 100, reason: 'network trouble', idempotency_key: `indet-${c.label.replace(/\W/g, '')}` });
    expect(r.status).toBe(502);
    const body = await r.json() as any;
    expect(body.code).toBe('stripe_indeterminate');
    // The operator must be steered to the SAME key — a new one is what duplicates.
    expect(body.error).toContain('SAME idempotency key');
    expect(body.error).toContain('Do not retry with a new key');

    const [row] = await requests(pi);
    expect(row.state).toBe('pending');                 // resumable, NOT 'failed'
    expect(row.failure_message).toBe(c.throws.message);
    expect(await balance(org)).toBe(600_000_000);
  });
}

dbTest('an indeterminate failure whose refund DID land is adopted on retry, not duplicated', async () => {
  const { org, pi } = await seedPurchase();
  // The call reached Stripe and created the refund; the answer was lost on the
  // way back. This is the case that used to end in two refunds.
  stripeState.createThrows = { message: 'socket hang up', code: 'ECONNRESET', type: 'api_connection_error' } as any;
  const first = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'lost answer', idempotency_key: 'lost-1' });
  expect(first.status).toBe(502);

  const [row] = await requests(pi);
  stripeState.byPi.set(pi, [{
    id: 're_landed_anyway', status: 'succeeded', amount: 10_000, currency: 'usd',
    charge: 'ch_' + pi, payment_intent: pi, reason: 'requested_by_customer',
    metadata: { platinum_request_id: row.id },
  }]);
  stripeState.createThrows = null;

  const second = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'lost answer', idempotency_key: 'lost-1' });
  expect(second.status).toBe(200);
  const body = await second.json() as any;
  expect(body.resumed).toBe(true);
  expect(body.refund_id).toBe('re_landed_anyway');
  expect(stripeState.refundsCreated.length).toBe(0);   // nothing new was created
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
});

dbTest('a definitive refusal still goes terminal', async () => {
  const { pi } = await seedPurchase();
  stripeState.createThrows = { message: 'charge already refunded', code: 'charge_already_refunded', type: 'invalid_request_error', statusCode: 400 } as any;
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'definitive', idempotency_key: 'definitive-1' });
  expect(r.status).toBe(502);
  expect((await r.json() as any).code).toBe('stripe_refund_failed');
  expect((await requests(pi))[0].state).toBe('failed');
});

// ── a completed refund must not block its own recovery ────────────────────

dbTest('a stalled FULL refund resumes even though nothing is refundable any more', async () => {
  const { org, pi } = await seedPurchase();
  const stalled = await stallClaim(org, pi, 'fullstall', 50_000);
  // Attempt 1 refunded the payment IN FULL and its answer was lost, so Stripe now
  // reports 0 refundable. The retry used to 409 `nothing_refundable` on the
  // pre-check and never reach the recovery path written for exactly this case,
  // leaving the clawback stranded on a webhook that may never come.
  stripeState.amountRefunded = 50_000;
  stripeState.byPi.set(pi, [{
    id: 're_full_landed', status: 'succeeded', amount: 50_000, currency: 'usd',
    charge: 'ch_' + pi, payment_intent: pi, metadata: { platinum_request_id: stalled },
  }]);

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'retry the full refund', idempotency_key: 'fullstall' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.resumed).toBe(true);
  expect(body.refund_id).toBe('re_full_landed');
  expect(stripeState.refundsCreated.length).toBe(0);
  // The whole $600 grant comes back for the whole $500 charge.
  expect(await balance(org)).toBe(0);
  expect((await requests(pi))[0].state).toBe('succeeded');
});

dbTest('a FRESH refund is still refused when nothing is refundable', async () => {
  const { pi } = await seedPurchase();
  stripeState.amountRefunded = 50_000;
  // No prior claim ⇒ the validation must still bite. Moving the retry check
  // earlier must not have disabled the guard for genuinely new refunds.
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'nothing left', idempotency_key: 'fresh-nothing' });
  expect(r.status).toBe(409);
  expect((await r.json() as any).code).toBe('nothing_refundable');
});

// ── one payment, many names ───────────────────────────────────────────────

dbTest('the same key under a DIFFERENT url alias is the same refund', async () => {
  const { org } = await seedPurchase();
  // Give this payment a checkout session as well, so it is addressable by both
  // `pi_…` and `cs_…` — getPayment() resolves either to the same row.
  const [led] = await pg!`SELECT id, external_ref FROM credit_ledger WHERE org_id = ${org} AND type = 'purchase'`;
  const pi = led.external_ref as string;
  const cs = 'cs_alias_' + pi;
  await pg!`UPDATE credit_ledger SET metadata = ${pg!.json({ payment_intent: pi, checkout_session: cs })}
             WHERE id = ${led.id}`;

  const a = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'alias test', idempotency_key: 'alias-1' });
  expect(a.status).toBe(200);
  expect((await a.json() as any).applied).toBe(true);

  // THE assertion. The key used to be namespaced on the URL string, so the same
  // payment addressed as cs_… produced a different key, collided with nothing,
  // and issued a SECOND real refund.
  const b = await post(admin, `/internal/admin/payments/${cs}/refund`,
    { amount_usd: 100, reason: 'alias test', idempotency_key: 'alias-1' });
  expect(b.status).toBe(200);
  const body = await b.json() as any;
  expect(body.applied).toBe(false);
  expect(body.message).toContain('already issued');
  expect(stripeState.refundsCreated.length).toBe(1);
  expect((await requests(pi)).length).toBe(1);
  // And via the ledger id — the third name for the same payment.
  const cRes = await post(admin, `/internal/admin/payments/${led.id}/refund`,
    { amount_usd: 100, reason: 'alias test', idempotency_key: 'alias-1' });
  expect((await cRes.json() as any).applied).toBe(false);
  expect(stripeState.refundsCreated.length).toBe(1);
  expect(await balance(org)).toBe(600_000_000 - 120_000_000);
});

// ── failure handling ──────────────────────────────────────────────────────

dbTest('a Stripe failure marks the claim failed and never moves the ledger', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.createThrows = { message: 'charge_already_refunded', code: 'charge_already_refunded' };

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'will fail', idempotency_key: 'fail-1' });
  expect(r.status).toBe(502);
  expect((await r.json() as any).code).toBe('stripe_refund_failed');

  expect(await balance(org)).toBe(600_000_000);      // untouched
  const [req] = await requests(pi);
  expect(req.state).toBe('failed');
  expect(req.failure_code).toBe('charge_already_refunded');
  expect(req.stripe_refund_id).toBeNull();
});

dbTest('a PENDING refund records the request but defers the clawback to settlement', async () => {
  const { org, pi } = await seedPurchase();
  stripeState.refundStatus = 'pending';
  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'slow rail', idempotency_key: 'pending-1' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.state).toBe('pending');
  expect(body.clawback.applied).toBe(false);
  // Money the customer has not received back must not be taken from their wallet.
  expect(await balance(org)).toBe(600_000_000);
  expect((await requests(pi))[0].state).toBe('pending');
});

// ── the consequences panel ────────────────────────────────────────────────

dbTest('the response reports the auto-top-up re-charge risk a refund creates', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  // Armed, with a card, threshold above what the balance will be post-refund.
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = 'pm_x'
             WHERE org_id = ${org}`;

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'refund a top-up', idempotency_key: 'topup-risk' });
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.consequences.balance_micros).toBe(0);
  // THE warning. The org is armed, has a card, and is now under its threshold —
  // a charge waiting to happen. `will_recharge` also requires the fleet flag
  // (off by default, and off in this test env), so the org-level risk is
  // reported SEPARATELY: reporting only the flag-gated answer would tell an
  // operator "no re-charge" about an org that gets charged the day someone
  // flips flags.auto_topup on.
  const at = body.consequences.auto_topup;
  expect(at.armed).toBe(true);
  expect(at.below_threshold).toBe(true);
  expect(at.would_recharge_if_enabled).toBe(true);
  expect(at.feature_enabled).toBe(false);
  expect(at.will_recharge).toBe(false);
  expect(at.note).toContain('fleet-wide flag');
  expect(body.auto_topup_suspended).toBe(false);
});

dbTest('an org that is not armed reports WHY, not a bare false', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  // Opted in and under threshold, but with no card selected: the sweep has
  // nothing to charge. An operator needs the reason, not just the verdict.
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = NULL
             WHERE org_id = ${org}`;
  const body = await (await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'no card', idempotency_key: 'nocard' })).json() as any;
  const at = body.consequences.auto_topup;
  expect(at.armed).toBe(false);
  expect(at.would_recharge_if_enabled).toBe(false);
  expect(at.note).toContain('no card');
});

dbTest('suspend_auto_topup trips the breaker in the same gesture', async () => {
  const { org, pi } = await seedPurchase({ cashCents: 5_500, creditMicros: 55_000_000 });
  await pg!`UPDATE credit_accounts
               SET auto_topup_enabled = true, auto_topup_threshold_micros = 50000000,
                   auto_topup_amount_micros = 50000000, auto_topup_payment_method_id = 'pm_x'
             WHERE org_id = ${org}`;

  const r = await post(admin, `/internal/admin/payments/${pi}/refund`,
    { reason: 'refund a top-up', idempotency_key: 'topup-suspend', suspend_auto_topup: true });
  const body = await r.json() as any;
  expect(body.auto_topup_suspended).toBe(true);
  expect(body.consequences.auto_topup.suspended).toBe(true);
  expect(body.consequences.auto_topup.armed).toBe(false);
  expect(body.consequences.auto_topup.would_recharge_if_enabled).toBe(false);
  expect(body.consequences.auto_topup.will_recharge).toBe(false);
  // Suspension leaves the SETTINGS intact, so resuming restores the exact prior
  // behaviour with no state to reconstruct.
  const [acct] = await pg!`SELECT auto_topup_enabled, auto_topup_threshold_micros, auto_topup_suspended_at
                             FROM credit_accounts WHERE org_id = ${org}`;
  expect(acct.auto_topup_enabled).toBe(true);
  expect(Number(acct.auto_topup_threshold_micros)).toBe(50_000_000);
  expect(acct.auto_topup_suspended_at).not.toBeNull();

  // …and the resume endpoint re-arms it.
  const resumed = await post(admin, `/internal/admin/orgs/${org}/auto-topup/resume`, {});
  expect(resumed.status).toBe(200);
  expect((await resumed.json() as any).consequences.auto_topup.suspended).toBe(false);
});

// ── the detail view ───────────────────────────────────────────────────────

dbTest('the detail view surfaces Stripe drift our ledger cannot see', async () => {
  const { pi } = await seedPurchase();
  // A refund issued in the Stripe dashboard whose webhook never arrived: Stripe
  // knows, our ledger does not. Before this view that stayed invisible until
  // someone reconciled the books by hand.
  stripeState.amountRefunded = 12_345;

  const r = await admin.request(`/internal/admin/payments/${pi}`);
  expect(r.status).toBe(200);
  const body = await r.json() as any;
  expect(body.drift).toBeTruthy();
  expect(body.drift.stripe_refunded_cents).toBe(12_345);
  expect(body.drift.local_refunded_cents).toBe(0);
  expect(body.drift.delta_cents).toBe(12_345);
  expect(body.stripe.refundable_cents).toBe(50_000 - 12_345);
});

dbTest('no drift is reported when Stripe and the ledger agree', async () => {
  const { pi } = await seedPurchase();
  await post(admin, `/internal/admin/payments/${pi}/refund`,
    { amount_usd: 100, reason: 'agreed', idempotency_key: 'agree-1' });
  const body = await (await admin.request(`/internal/admin/payments/${pi}`)).json() as any;
  expect(body.drift).toBeNull();
  expect(body.payment.refunded_cents).toBe(10_000);
  expect(body.refund_requests.length).toBe(1);
});
