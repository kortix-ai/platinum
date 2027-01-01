// Auto top-up recovery and fairness, against a REAL Postgres.
//
// Each case here is a reproduced defect, not a unit of coverage:
//   - the stale-attempt reaper INITIATED a new charge for a customer who had
//     turned auto top-up off after the original request died before Stripe;
//   - 100 accounts the sweep could never charge filled every batch, so a
//     101st, perfectly chargeable account was never reached;
//   - a transient issuer decline (retry recommended) suspended auto top-up for
//     good when it arrived by webhook or was read back by the reaper, and an
//     invoice-mode charge still suspended it as "authentication required";
//   - a pause notice whose email failed was never retried.
//
// Stripe is the ONLY mocked dependency; the database is real.
//
// Run: bun test src/autoTopup.hardening.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg } from './test/factories';

const M = 1_000_000;
const RUN = `${process.pid}_${Date.now().toString(36)}`;
let piSeq = 0;   // never reset: stripe_payment_intent_id is globally UNIQUE

const stripeState: any = {
  piCreate: [] as any[],
  piStatus: 'succeeded' as string,
  piCreateThrow: null as any,
  retrieved: null as any,
  invoice: null as any,
  invoiceMode: false,
  invoicePay: null as any,
  voided: [] as string[],
  upsertThrowOn: null as string | null,
};

mock.module('./stripe', () => ({
  billingConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => {
        stripeState.piCreate.push({ args, opts });
        if (stripeState.piCreateThrow) throw stripeState.piCreateThrow;
        return { id: `pi_hard_${RUN}_${++piSeq}`, status: stripeState.piStatus };
      },
      retrieve: async (id: string) => ({ id, ...(stripeState.retrieved ?? { status: 'processing' }) }),
      update: async (id: string) => ({ id }),
      // An exhausted history: nothing tagged with the attempt exists at Stripe.
      list: async () => ({ data: [], has_more: false }),
    },
    paymentMethods: { detach: async (id: string) => ({ id }) },
    invoices: {
      create: async (args: any) => ({ id: `in_hard_${RUN}_${++piSeq}`, status: 'draft', metadata: args.metadata }),
      finalizeInvoice: async (id: string) => ({ id, status: 'open', payment_intent: `pi_hard_${RUN}_inv_${id}` }),
      pay: async (id: string) => ({
        id, ...(stripeState.invoicePay ?? { status: 'paid', payment_intent: { id: `pi_hard_${RUN}_inv_${id}`, status: 'succeeded' } }),
      }),
      retrieve: async (id: string) => ({ id, ...stripeState.invoice }),
      voidInvoice: async (id: string) => { stripeState.voided.push(id); return { id, status: 'void' }; },
    },
    invoiceItems: { create: async () => ({}) },
  }),
}));

// The invoice mirror table is not what these cases are about; keep the real
// helpers and skip the mirror write (or fail it, to stand in for a DB error).
const invoices = { ...(await import('./billingInvoices')) };
mock.module('./billingInvoices', () => ({
  ...invoices,
  upsertInvoice: async (inv: any) => {
    if (stripeState.upsertThrowOn && inv?.status === stripeState.upsertThrowOn) {
      const e: any = new Error('terminating connection due to administrator command');
      e.code = '57P01';
      throw e;
    }
    return undefined;
  },
}));

// Capture outbound mail instead of sending it.
const sent: any[] = [];
let mailDown = false;
mock.module('./email/client', () => ({
  sendEmail: async (m: any) => {
    if (mailDown) return { sent: false, status: 403, error: 'provider refused' };
    sent.push(m);
    return { sent: true };
  },
  appBaseUrl: () => 'http://localhost:3000',
  emailEnabled: () => true,
  emailFrom: () => ({ email: 'noreply@platinum.dev', name: 'Platinum' }),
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
  cfgBool: (k: string) => (k === 'flags.auto_topup' ? true
    : k === 'flags.topup_invoices' ? stripeState.invoiceMode : cfg.cfgBool(k)),
  cfgNumber: (k: string) => (k in cfgOverride ? cfgOverride[k] : cfg.cfgNumber(k)),
}));

const {
  sweepAutoTopups, reconcileTopupFailed, reconcileTopupSucceeded, retryPauseNotices, recoverAutoTopup,
} = await import('./autoTopup');

let pg: ReturnType<typeof postgres> | null = null;
const orgs: string[] = [];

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

/** An org with a live card and auto top-up armed at threshold $10 / amount $50. */
async function armedOrg(balanceMicros: number): Promise<{ org: string; card: string }> {
  const org = await makeOrg(pg!);
  orgs.push(org);
  const card = 'pm_hard_' + org;
  await pg!`INSERT INTO billing_customers (org_id, stripe_customer_id, created_at)
            VALUES (${org}, ${'cus_hard_' + org}, now())`;
  await pg!`INSERT INTO billing_payment_methods
              (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, is_default, created_at)
            VALUES (${card}, ${org}, ${'pmstripe_' + org}, ${'cus_hard_' + org}, 'visa', '4242', 12, 2030, true, now())`;
  await pg!`INSERT INTO credit_accounts (org_id, balance_micros, auto_topup_enabled, auto_topup_threshold_micros,
              auto_topup_amount_micros, auto_topup_payment_method_id, updated_at)
            VALUES (${org}, ${balanceMicros}, true, ${10 * M}, ${50 * M}, ${card}, now())`;
  return { org, card };
}

/** A claimed attempt whose CP died before Stripe was ever called. */
async function strandedAttempt(org: string, card: string, minutesAgo: number): Promise<string> {
  const id = `tua_hard_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
              target_micros, charge_cents, credit_micros, stripe_idempotency_key, payment_method_id,
              charge_mode, created_at, updated_at)
            VALUES (${id}, ${org}, 'processing', ${1 * M}, ${10 * M}, ${60 * M}, 5900, ${59 * M},
                    ${'topup_' + id}, ${card}, 'payment_intent',
                    now() - make_interval(mins => ${minutesAgo}::int), now() - make_interval(mins => ${minutesAgo}::int))`;
  return id;
}

const balanceOf = async (org: string) =>
  Number(((await pg!`SELECT balance_micros FROM credit_accounts WHERE org_id = ${org}`) as any[])[0].balance_micros);
const suspendedOf = async (org: string) =>
  ((await pg!`SELECT auto_topup_suspended_at FROM credit_accounts WHERE org_id = ${org}`) as any[])[0]
    .auto_topup_suspended_at != null;

beforeAll(() => { if (DB_READY) pg = intPg(); });
afterAll(async () => {
  if (!pg) return;
  for (const o of orgs) await cleanup(pg, o).catch((e) => console.warn('[int] cleanup failed:', e?.message));
  await pg.end();
});

const reset = () => {
  stripeState.piCreate = []; stripeState.piStatus = 'succeeded'; stripeState.retrieved = null;
  stripeState.invoice = null; mailDown = false; stripeState.piCreateThrow = null;
  stripeState.invoiceMode = false; stripeState.invoicePay = null; stripeState.voided = [];
  stripeState.upsertThrowOn = null;
};

dbTest('a stranded attempt is NOT re-sent to Stripe once the customer has turned auto top-up off', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 31);
  await pg!`UPDATE credit_accounts SET auto_topup_enabled = false WHERE org_id = ${org}`;

  await sweepAutoTopups();

  // Replaying an unused idempotency key IS a new charge. Nothing may be created.
  expect(stripeState.piCreate.filter((c: any) => c.args.metadata.org_id === org)).toHaveLength(0);
  expect(await balanceOf(org)).toBe(1 * M);
  // Stripe holds nothing tagged with the attempt, so the slot is released.
  const [a] = (await pg!`SELECT state, failure_code FROM topup_attempts WHERE id = ${id}`) as any[];
  expect(a.state).toBe('failed');
  expect(a.failure_code).toBe('abandoned');
});

dbTest('a stranded attempt whose account recovered above threshold is not re-sent either', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  await strandedAttempt(org, card, 31);
  await pg!`UPDATE credit_accounts SET balance_micros = ${40 * M} WHERE org_id = ${org}`;

  await sweepAutoTopups();

  expect(stripeState.piCreate.filter((c: any) => c.args.metadata.org_id === org)).toHaveLength(0);
});

dbTest('a stranded attempt on a still-armed account is still resolved by replaying its own key', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 31);

  await sweepAutoTopups();

  const replays = stripeState.piCreate.filter((c: any) => c.args.metadata.org_id === org);
  expect(replays).toHaveLength(1);
  expect(replays[0].opts.idempotencyKey).toBe('topup_' + id);
  expect(await balanceOf(org)).toBe(60 * M);
});

dbTest('accounts that cannot be charged this cycle do not starve a chargeable one', async () => {
  reset();
  // 100 accounts, lowest balances first, each out of attempts for the day.
  for (let i = 0; i < 100; i++) {
    const { org, card } = await armedOrg(-100 * M - i);
    await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
                target_micros, charge_cents, credit_micros, stripe_idempotency_key, payment_method_id, created_at, updated_at)
              SELECT ${'tua_cap_' + org + '_'} || g, ${org}, 'failed', ${-100 * M}, ${10 * M}, ${60 * M}, 100, ${M},
                     ${'topup_cap_' + org + '_'} || g, ${card},
                     now() - interval '2 hours' + g * interval '1 minute', now() - interval '2 hours'
                FROM generate_series(1, 6) g`;
  }
  const { org: fresh } = await armedOrg(1 * M);

  await sweepAutoTopups();

  expect(stripeState.piCreate.filter((c: any) => c.args.metadata.org_id === fresh)).toHaveLength(1);
  expect(await balanceOf(fresh)).toBe(60 * M);
});

dbTest('a transient decline delivered by webhook fails the attempt WITHOUT suspending', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 1);
  const piId = `pi_hard_${RUN}_wh`;
  await pg!`UPDATE topup_attempts SET stripe_payment_intent_id = ${piId} WHERE id = ${id}`;

  await reconcileTopupFailed({
    id: piId,
    metadata: { org_id: org, topup_attempt_id: id },
    last_payment_error: { code: 'card_declined', decline_code: 'issuer_not_available', message: 'try again' },
  }, 'evt_hard_transient');

  const [a] = (await pg!`SELECT state FROM topup_attempts WHERE id = ${id}`) as any[];
  expect(a.state).toBe('failed');
  expect(await suspendedOf(org)).toBe(false);
});

dbTest('a hard decline delivered by webhook still suspends', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 1);

  await reconcileTopupFailed({
    id: `pi_hard_${RUN}_wh2`,
    metadata: { org_id: org, topup_attempt_id: id },
    last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
  }, 'evt_hard_decline');

  expect(await suspendedOf(org)).toBe(true);
});

dbTest('the reaper reading back a transiently declined PaymentIntent does not suspend', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 61);
  await pg!`UPDATE topup_attempts SET stripe_payment_intent_id = ${`pi_hard_${RUN}_reap`} WHERE id = ${id}`;
  // An off-session decline leaves the PaymentIntent in requires_payment_method.
  stripeState.retrieved = {
    status: 'requires_payment_method',
    last_payment_error: { code: 'card_declined', decline_code: 'try_again_later' },
  };

  await sweepAutoTopups();

  const [a] = (await pg!`SELECT state FROM topup_attempts WHERE id = ${id}`) as any[];
  expect(a.state).toBe('failed');
  expect(await suspendedOf(org)).toBe(false);
});

dbTest('a pause emails the billing contacts once, and not again while it persists', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const uid = `usr_hard_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  const email = `${uid}@example.test`;
  await pg!`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${uid}, 'Owner', ${email}, true, now(), now())`;
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
            VALUES (${'mem_' + uid}, ${org}, ${uid}, 'owner', now())`;
  const decline = (id: string, evt: string) => reconcileTopupFailed({
    id: `pi_hard_${RUN}_${evt}`, metadata: { org_id: org, topup_attempt_id: id },
    last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
  }, evt);
  const before = sent.length;

  await decline(await strandedAttempt(org, card, 1), 'evt_mail_1');
  await new Promise((r) => setTimeout(r, 50));             // delivery is fire-and-forget
  const mine = () => sent.slice(before).filter((m) => m.to === email);
  expect(mine()).toHaveLength(1);
  expect(mine()[0].subject).toContain('Auto top-up is paused');

  // A second decline reported for the same pause does not mail again.
  await pg!`UPDATE topup_attempts SET state = 'failed' WHERE org_id = ${org}`;
  await decline(await strandedAttempt(org, card, 1), 'evt_mail_2');
  await new Promise((r) => setTimeout(r, 50));
  expect(mine()).toHaveLength(1);

  await pg!`DELETE FROM bauth_member WHERE user_id = ${uid}`;
  await pg!`DELETE FROM bauth_user WHERE id = ${uid}`;
});

dbTest('an invoice-mode transient decline read back by the reaper does not suspend', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const id = await strandedAttempt(org, card, 61);
  const invId = `in_hard_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  await pg!`UPDATE topup_attempts SET charge_mode = 'invoice', stripe_invoice_id = ${invId} WHERE id = ${id}`;
  stripeState.invoice = {
    status: 'open',
    payment_intent: {
      id: `pi_hard_${RUN}_inv`, status: 'requires_payment_method',
      last_payment_error: { code: 'card_declined', decline_code: 'issuer_not_available' },
    },
  };

  await sweepAutoTopups();

  const [a] = (await pg!`SELECT state, failure_code FROM topup_attempts WHERE id = ${id}`) as any[];
  expect(a.state).toBe('failed');
  expect(a.failure_code).toBe('issuer_not_available');
  expect(await suspendedOf(org)).toBe(false);
});

dbTest('a pause notice whose email failed is re-sent once mail recovers, and only once', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const uid = `usr_hard_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  const email = `${uid}@example.test`;
  await pg!`INSERT INTO bauth_user (id, name, email, email_verified, created_at, updated_at)
            VALUES (${uid}, 'Owner', ${email}, true, now(), now())`;
  await pg!`INSERT INTO bauth_member (id, organization_id, user_id, role, created_at)
            VALUES (${'mem_' + uid}, ${org}, ${uid}, 'owner', now())`;
  const mine = () => sent.filter((m) => m.to === email);
  const row = async () => ((await pg!`SELECT delivered_at, delivery_attempted_at FROM billing_notifications
                                        WHERE org_id = ${org} AND kind = 'topup_failed'`) as any[])[0];

  mailDown = true;
  await reconcileTopupFailed({
    id: `pi_hard_${RUN}_down`, metadata: { org_id: org, topup_attempt_id: await strandedAttempt(org, card, 1) },
    last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
  }, 'evt_mail_down');
  await new Promise((r) => setTimeout(r, 50));
  expect(mine()).toHaveLength(0);
  expect((await row()).delivered_at).toBeNull();

  // Too soon to retry: the first attempt is still inside the back-off.
  mailDown = false;
  await retryPauseNotices();
  expect(mine()).toHaveLength(0);

  await pg!`UPDATE billing_notifications SET delivery_attempted_at = now() - interval '6 minutes'
             WHERE org_id = ${org} AND kind = 'topup_failed'`;
  await retryPauseNotices();
  expect(mine()).toHaveLength(1);
  expect((await row()).delivered_at).not.toBeNull();

  await pg!`UPDATE billing_notifications SET delivery_attempted_at = now() - interval '6 minutes'
             WHERE org_id = ${org} AND kind = 'topup_failed'`;
  await retryPauseNotices();
  expect(mine()).toHaveLength(1);

  await pg!`DELETE FROM bauth_member WHERE user_id = ${uid}`;
  await pg!`DELETE FROM bauth_user WHERE id = ${uid}`;
});

const attemptOf = async (id: string) =>
  ((await pg!`SELECT state, failure_code, stripe_payment_intent_id FROM topup_attempts WHERE id = ${id}`) as any[])[0];
const notice = async (org: string, kind: string) =>
  ((await pg!`SELECT cleared_at, delivered_at FROM billing_notifications WHERE org_id = ${org} AND kind = ${kind}`) as any[])[0] ?? null;

dbTest('an invoice-mode charge Stripe collected is granted even when the mirror write after it fails', async () => {
  reset();
  stripeState.invoiceMode = true;
  stripeState.upsertThrowOn = 'paid';           // the DB write AFTER the money moved
  const { org } = await armedOrg(1 * M);

  await sweepAutoTopups();

  const [a] = (await pg!`SELECT id, state FROM topup_attempts WHERE org_id = ${org}`) as any[];
  expect(a.state).toBe('succeeded');
  expect(await balanceOf(org)).toBe(60 * M);
  expect(stripeState.voided).toHaveLength(0);
  expect(await suspendedOf(org)).toBe(false);
});

dbTest('re-enabling auto top-up does not release an attempt whose charge outcome is still unknown', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  // The Stripe call timed out 20 minutes ago: the charge may well exist.
  const id = await strandedAttempt(org, card, 20);
  await pg!`UPDATE topup_attempts SET failure_code = 'StripeConnectionError' WHERE id = ${id}`;
  await pg!`UPDATE credit_accounts SET auto_topup_suspended_at = now(), auto_topup_suspended_reason = 'dispute:dp_1'
             WHERE org_id = ${org}`;

  await recoverAutoTopup(org);
  await sweepAutoTopups();

  expect((await attemptOf(id)).state).toBe('processing');
  // No second charge under a fresh key while the first is unresolved.
  expect(stripeState.piCreate.filter((c: any) => c.args.metadata.org_id === org)).toHaveLength(0);
});

dbTest('a 409 idempotency_key_in_use on the charge holds the slot instead of suspending', async () => {
  reset();
  const e: any = new Error('There is currently another in-progress request using this Idempotent Key');
  e.type = 'StripeInvalidRequestError'; e.code = 'idempotency_key_in_use'; e.statusCode = 409;
  e.raw = { type: 'invalid_request_error', code: 'idempotency_key_in_use' };
  stripeState.piCreateThrow = e;
  const { org } = await armedOrg(1 * M);

  await sweepAutoTopups();

  const [a] = (await pg!`SELECT state FROM topup_attempts WHERE org_id = ${org}`) as any[];
  expect(a.state).toBe('processing');
  expect(await suspendedOf(org)).toBe(false);
});

dbTest('an invoice whose payment was never attempted is abandoned, not reported as needing authentication', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  // The CP died between finalizing the invoice and paying it.
  const id = await strandedAttempt(org, card, 31);
  const invId = `in_hard_${RUN}_${Math.random().toString(36).slice(2, 8)}`;
  await pg!`UPDATE topup_attempts SET charge_mode = 'invoice', stripe_invoice_id = ${invId} WHERE id = ${id}`;
  stripeState.invoice = {
    status: 'open', attempted: false, attempt_count: 0,
    payment_intent: { id: `pi_hard_${RUN}_never`, status: 'requires_payment_method', last_payment_error: null },
  };

  await sweepAutoTopups();

  const a = await attemptOf(id);
  expect(a.state).toBe('failed');
  expect(a.failure_code).not.toBe('authentication_required');
  expect(await suspendedOf(org)).toBe(false);
  expect(stripeState.voided).toContain(invId);
});

dbTest('a redelivered success for an old top-up does not clear a newer pause notice', async () => {
  reset();
  const { org, card } = await armedOrg(1 * M);
  const first = await strandedAttempt(org, card, 120);
  const firstPi = `pi_hard_${RUN}_old_${Math.random().toString(36).slice(2, 8)}`;
  await pg!`UPDATE topup_attempts SET stripe_payment_intent_id = ${firstPi} WHERE id = ${first}`;
  const success = { id: firstPi, metadata: { org_id: org, topup_attempt_id: first } };
  await reconcileTopupSucceeded(success, 'evt_old_ok');

  // A later attempt is declined: auto top-up pauses and the notice is armed.
  await reconcileTopupFailed({
    id: `pi_hard_${RUN}_new_${Math.random().toString(36).slice(2, 8)}`,
    metadata: { org_id: org, topup_attempt_id: await strandedAttempt(org, card, 1) },
    last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
  }, 'evt_new_fail');
  expect((await notice(org, 'topup_failed'))?.cleared_at).toBeNull();

  // Stripe redelivers the OLD success.
  await reconcileTopupSucceeded(success, 'evt_old_ok');

  expect(await suspendedOf(org)).toBe(true);
  expect((await notice(org, 'topup_failed'))?.cleared_at).toBeNull();
  expect(await balanceOf(org)).toBe(60 * M);
});

dbTest('a top-up clamped to the daily cap and settled by webhook still sends the daily-limit notice', async () => {
  reset();
  stripeState.piStatus = 'processing';          // async capture: the webhook settles it
  const { org, card } = await armedOrg(1 * M);
  // $480 of the $500 cap already charged today.
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros, target_micros,
              charge_cents, credit_micros, stripe_idempotency_key, payment_method_id, created_at, updated_at, settled_at)
            VALUES (${'tua_cap_prev_' + org}, ${org}, 'succeeded', 0, ${10 * M}, ${60 * M}, 48000, ${480 * M},
                    ${'k_cap_prev_' + org}, ${card}, now() - interval '2 hours', now() - interval '2 hours', now())`;

  await sweepAutoTopups();
  const [a] = (await pg!`SELECT id, charge_cents, stripe_payment_intent_id FROM topup_attempts
                          WHERE org_id = ${org} AND state = 'processing'`) as any[];
  expect(Number(a.charge_cents)).toBe(2000);                // the partial top-up
  expect(await notice(org, 'topup_cap_reached')).toBeNull();

  await reconcileTopupSucceeded({ id: a.stripe_payment_intent_id, metadata: { org_id: org, topup_attempt_id: a.id } }, 'evt_cap_ok');

  const n = await notice(org, 'topup_cap_reached');
  expect(n).not.toBeNull();
  expect(n.cleared_at).toBeNull();
});
