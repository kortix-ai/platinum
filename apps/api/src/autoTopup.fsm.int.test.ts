// The auto top-up state machine against a REAL Postgres: the moves that must be
// refused, and the re-arm that must close the old charge at Stripe first.
//
//   • a customer re-enable never lifts an admin:/dispute: HOLD, even one that
//     lands after the route read the account (the check and the clear used to be
//     two statements apart);
//   • a transient Stripe error surfacing after the webhook already settled the
//     attempt does not drag it from succeeded back to processing;
//   • re-arming cancels a requires_action attempt's PaymentIntent at Stripe
//     before releasing it, and re-arms nothing when Stripe will not confirm.
//
// Stripe is the ONLY mocked dependency. Run: bun test src/autoTopup.fsm.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg } from './test/factories';

const M = 1_000_000;
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let piSeq = 0;

const stripeState: any = {
  piCreate: [] as any[],
  piCreateImpl: null as null | ((args: any, opts: any) => Promise<any>),
  cancels: [] as any[],
  cancelImpl: null as null | ((id: string) => Promise<any>),
  retrieved: { status: 'requires_action' } as any,
  invoices: [] as any[],
  piListThrows: false,
};

mock.module('./stripe', () => ({
  billingConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => {
        stripeState.piCreate.push({ args, opts });
        if (stripeState.piCreateImpl) return stripeState.piCreateImpl(args, opts);
        return { id: `pi_fsm_${RUN}_${++piSeq}`, status: 'processing' };
      },
      retrieve: async (id: string) => ({ id, ...stripeState.retrieved }),
      cancel: async (id: string, params: any, opts: any) => {
        stripeState.cancels.push({ id, params, opts });
        if (stripeState.cancelImpl) return stripeState.cancelImpl(id);
        return { id, status: 'canceled' };
      },
      list: async () => {
        if (stripeState.piListThrows) throw new Error('stripe unavailable');
        return { data: [] };
      },
    },
    invoices: {
      list: async () => ({ data: stripeState.invoices, has_more: false }),
      retrieve: async (id: string) => stripeState.invoices.find((i: any) => i.id === id) ?? { id, status: 'open' },
      voidInvoice: async (id: string) => ({ id, status: 'void' }),
    },
    paymentMethods: { detach: async (id: string) => ({ id }) },
  }),
}));

const cfg = { ...(await import('./config')) };
const cfgOverride: Record<string, number> = {
  'billing.auto_topup_min_amount_usd': 5,
  'billing.auto_topup_max_amount_usd': 2000,
  'billing.auto_topup_daily_cap_usd': 500,
  'billing.auto_topup_max_attempts_per_day': 6,
  'billing.auto_topup_cooldown_minutes': 15,
};
mock.module('./config', () => ({
  ...cfg,
  cfgBool: (k: string) => (k === 'flags.auto_topup' ? true : k === 'flags.topup_invoices' ? false : cfg.cfgBool(k)),
  cfgNumber: (k: string) => (k in cfgOverride ? cfgOverride[k] : cfg.cfgNumber(k)),
}));

const { sweepAutoTopups, recoverAutoTopup, reconcileTopupSucceeded } = await import('./autoTopup');
const { clearAutoTopupSuspension, liftAutoTopupHold, suspendAutoTopup } = await import('./credits');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let CARD_ID = '';

async function cleanup(pgc: ReturnType<typeof postgres>, org: string) {
  await pgc`DELETE FROM topup_attempts WHERE org_id = ${org}`;
  await pgc`DELETE FROM credit_ledger WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_payment_methods WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_customers WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_notifications WHERE org_id = ${org}`;
  await pgc`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  await pgc`DELETE FROM audit_events WHERE org_id = ${org}`;
  await pgc`DELETE FROM bauth_organization WHERE id = ${org}`;
}

async function reseed() {
  await pg!`DELETE FROM topup_attempts WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM credit_ledger WHERE org_id = ${ORG}`;
  await pg!`UPDATE credit_accounts SET balance_micros = ${1 * M}, auto_topup_enabled = true,
              auto_topup_threshold_micros = ${10 * M}, auto_topup_amount_micros = ${50 * M},
              auto_topup_payment_method_id = ${CARD_ID}, auto_topup_suspended_at = NULL,
              auto_topup_suspended_reason = NULL, negative_since = NULL
            WHERE org_id = ${ORG}`;
  stripeState.piCreate = [];
  stripeState.piCreateImpl = null;
  stripeState.cancels = [];
  stripeState.cancelImpl = null;
  stripeState.retrieved = { status: 'requires_action' };
  stripeState.invoices = [];
  stripeState.piListThrows = false;
}

/** An in-flight attempt the CP lost track of `hoursAgo` hours ago. */
async function strand(mode: 'payment_intent' | 'invoice', hoursAgo: number): Promise<string> {
  const id = `tua_fsm_${RUN}_${++piSeq}`;
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
              target_micros, charge_cents, credit_micros, stripe_idempotency_key, payment_method_id,
              charge_mode, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'processing', 0, ${10 * M}, ${60 * M}, 5900, ${59 * M},
                    ${'topup_' + id}, ${CARD_ID}, ${mode},
                    now() - make_interval(hours => ${hoursAgo}), now() - make_interval(hours => ${hoursAgo}))`;
  // Off, so the sweep half of the cycle cannot charge: only the reaper acts.
  await pg!`UPDATE credit_accounts SET auto_topup_enabled = false WHERE org_id = ${ORG}`;
  return id;
}

const account = async () =>
  ((await pg!`SELECT balance_micros, auto_topup_suspended_at, auto_topup_suspended_reason
                FROM credit_accounts WHERE org_id = ${ORG}`) as any[])[0];
const attempt = async (id: string) =>
  ((await pg!`SELECT state, granted_at FROM topup_attempts WHERE id = ${id}`) as any[])[0];

/** A requires_action attempt with a live PaymentIntent, and the suspension it caused. */
async function wedgeRequiresAction(): Promise<{ id: string; pi: string }> {
  const id = `tua_fsm_${RUN}_${++piSeq}`;
  const pi = `pi_fsm_${RUN}_${++piSeq}`;
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
              target_micros, charge_cents, credit_micros, stripe_idempotency_key, stripe_payment_intent_id,
              payment_method_id, created_at, updated_at)
            VALUES (${id}, ${ORG}, 'requires_action', 0, ${10 * M}, ${60 * M}, 5900, ${59 * M},
                    ${'topup_' + id}, ${pi}, ${CARD_ID}, now(), now())`;
  await suspendAutoTopup(ORG, 'authentication required');
  return { id, pi };
}

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG}, 0, now())`;
  await pg`INSERT INTO billing_customers (org_id, stripe_customer_id, created_at)
           VALUES (${ORG}, ${'cus_fsm_' + ORG}, now())`;
  CARD_ID = 'pm_fsm_' + ORG;
  await pg`INSERT INTO billing_payment_methods
             (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, is_default, created_at)
           VALUES (${CARD_ID}, ${ORG}, ${'pmstripe_' + ORG}, ${'cus_fsm_' + ORG}, 'visa', '4242', 12, 2030, true, now())`;
});

afterAll(async () => {
  if (!pg) return;
  await cleanup(pg, ORG).catch((e) => console.warn('[int] cleanup failed:', e?.message));
  await pg.end();
});

// ── the HOLD is the operator's, not the customer's ─────────────────────────

dbTest('a dispute landing after the route read the account survives the customer clear', async () => {
  await reseed();
  await suspendAutoTopup(ORG, 'card declined (expired_card)');
  // The route read the account here and saw a clearable card decline...
  await suspendAutoTopup(ORG, 'dispute: dp_race');
  // ...then the chargeback landed, and the route goes on to clear.
  expect(await clearAutoTopupSuspension(ORG)).toBe(false);
  const a = await account();
  expect(a.auto_topup_suspended_at).not.toBeNull();
  expect(a.auto_topup_suspended_reason).toBe('dispute: dp_race');

  const rec = await recoverAutoTopup(ORG);
  expect(rec.cleared).toBe(false);
  expect((await account()).auto_topup_suspended_reason).toBe('dispute: dp_race');
});

dbTest('an admin hold is lifted only by the operator resume', async () => {
  await reseed();
  await suspendAutoTopup(ORG, 'admin: fraud review');
  expect(await clearAutoTopupSuspension(ORG)).toBe(false);
  expect((await account()).auto_topup_suspended_reason).toBe('admin: fraud review');
  await liftAutoTopupHold(ORG);
  const a = await account();
  expect(a.auto_topup_suspended_at).toBeNull();
  expect(a.auto_topup_suspended_reason).toBeNull();
});

dbTest('a card-failure suspension is still the customer\'s to clear', async () => {
  await reseed();
  await suspendAutoTopup(ORG, 'card declined (expired_card)');
  expect(await clearAutoTopupSuspension(ORG)).toBe(true);
  expect((await account()).auto_topup_suspended_at).toBeNull();
});

// ── terminal states stay terminal ─────────────────────────────────────────

dbTest('a transient error after the webhook settled the attempt does not move it back to processing', async () => {
  await reseed();
  // The webhook for the charge lands while the create call is still timing out.
  stripeState.piCreateImpl = async (args: any) => {
    const piId = `pi_fsm_${RUN}_${++piSeq}`;
    await reconcileTopupSucceeded({ id: piId, metadata: { topup_attempt_id: args.metadata.topup_attempt_id } }, 'evt_fsm');
    throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
  };
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  const rows = (await pg!`SELECT state, granted_at FROM topup_attempts WHERE org_id = ${ORG}`) as any[];
  expect(rows).toHaveLength(1);
  expect(rows[0].state).toBe('succeeded');
  expect(rows[0].granted_at).not.toBeNull();
  // The slot is free: succeeded is not in flight.
  const inflight = (await pg!`SELECT 1 FROM topup_attempts WHERE org_id = ${ORG} AND state IN ('pending','processing')`) as any[];
  expect(inflight).toHaveLength(0);
});

// ── re-arm closes the old charge at Stripe first ──────────────────────────

dbTest('re-arming cancels the requires_action PaymentIntent at Stripe, then releases it', async () => {
  await reseed();
  const w = await wedgeRequiresAction();
  const rec = await recoverAutoTopup(ORG);
  expect(rec.cleared).toBe(true);
  expect(rec.canceled).toBe(1);
  expect(stripeState.cancels).toHaveLength(1);
  expect(stripeState.cancels[0].id).toBe(w.pi);
  expect(stripeState.cancels[0].opts?.idempotencyKey).toBe(`topup_${w.id}:cancel`);
  expect((await attempt(w.id)).state).toBe('canceled');
  expect((await account()).auto_topup_suspended_at).toBeNull();
});

dbTest('when Stripe will not confirm the cancel, nothing is re-armed or released', async () => {
  await reseed();
  const w = await wedgeRequiresAction();
  stripeState.cancelImpl = async () => { throw Object.assign(new Error('boom'), { type: 'StripeAPIError' }); };
  stripeState.retrieved = { status: 'requires_action' };
  const rec = await recoverAutoTopup(ORG);
  expect(rec.cleared).toBe(false);
  expect((rec as any).reason).toBe('stripe_unresolved');
  expect((await attempt(w.id)).state).toBe('requires_action');
  expect((await account()).auto_topup_suspended_reason).toBe('authentication required');
});

dbTest('a requires_action charge the customer completed meanwhile is granted, not canceled', async () => {
  await reseed();
  const w = await wedgeRequiresAction();
  stripeState.cancelImpl = async () => {
    throw Object.assign(new Error('This PaymentIntent has already succeeded'), { type: 'StripeInvalidRequestError', code: 'payment_intent_unexpected_state' });
  };
  stripeState.retrieved = { status: 'succeeded' };
  const before = Number((await account()).balance_micros);
  const rec = await recoverAutoTopup(ORG);
  expect(rec.cleared).toBe(true);
  expect(rec.canceled).toBe(0);
  const a = await attempt(w.id);
  expect(a.state).toBe('succeeded');
  expect(a.granted_at).not.toBeNull();
  expect(Number((await account()).balance_micros)).toBe(before + 59 * M);
});

// ── a wedged in-flight slot has a way out, or pages ───────────────────────

dbTest('an invoice-mode attempt past the key window with NO invoice at Stripe is abandoned, freeing the slot', async () => {
  await reseed();
  const id = await strand('invoice', 21);
  stripeState.invoices = [{ id: 'in_other', status: 'paid', metadata: { topup_attempt_id: 'tua_someone_else' } }];
  await sweepAutoTopups();
  expect((await attempt(id)).state).toBe('failed');
});

dbTest('an invoice-mode attempt past the key window whose invoice WAS paid is settled from it', async () => {
  await reseed();
  const id = await strand('invoice', 21);
  const before = Number((await account()).balance_micros);
  stripeState.invoices = [{
    id: `in_fsm_${RUN}_${++piSeq}`, status: 'paid', amount_due: 5900, amount_paid: 5900, currency: 'usd',
    payment_intent: { id: `pi_fsm_${RUN}_${++piSeq}`, status: 'succeeded' }, metadata: { topup_attempt_id: id },
  }];
  await sweepAutoTopups();
  const a = await attempt(id);
  expect(a.state).toBe('succeeded');
  expect(Number((await account()).balance_micros)).toBe(before + 59 * M);
});

dbTest('an attempt the reaper cannot resolve is left holding the slot AND pages an operator', async () => {
  await reseed();
  const id = await strand('payment_intent', 21);
  stripeState.piListThrows = true;                 // the read-only scan cannot reach Stripe
  await sweepAutoTopups();
  expect((await attempt(id)).state).toBe('processing');      // never guessed into "no charge"
  const audits = (await pg!`SELECT action FROM audit_events WHERE org_id = ${ORG} AND resource_id = ${id}`) as any[];
  expect(audits.map((r: any) => r.action)).toContain('billing.topup_stuck');
});
