// Auto top-up + purchase quotes against a REAL Postgres.
//
// The unit suites assert that a 23505 on the claim is handled; this file proves
// the constraint that produces it actually exists and actually bites. That
// distinction matters: `topup_attempts_one_inflight_idx` is a PARTIAL unique
// index, drizzle-kit cannot express one, and it was hand-appended to migration
// 0024 — so a future `db:generate` that regenerates the file could silently drop
// it and every unit test would still pass while production double-charged.
//
// Stripe is the ONLY mocked dependency (no network); the database is real.
//
// Run: bun test src/autoTopup.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg } from './test/factories';

const M = 1_000_000;
const RUN = `${process.pid}_${Date.now().toString(36)}`;

const stripeState: any = {
  piCreate: [] as any[],
  piStatus: 'processing' as string,
};

mock.module('./stripe', () => ({
  billingConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => {
        stripeState.piCreate.push({ args, opts });
        // Unique per RUN: stripe_payment_intent_id is globally UNIQUE, and a run
        // that aborts before afterAll leaves rows behind — a fixed pi_int_1 would
        // then fail every later run on 23505 instead of on its own assertions.
        return { id: `pi_int_${RUN}_${stripeState.piCreate.length}`, status: stripeState.piStatus };
      },
      retrieve: async (id: string) => ({ id, status: stripeState.piStatus }),
      list: async () => ({ data: [] }),
    },
    paymentMethods: { detach: async (id: string) => ({ id }) },
  }),
}));

// SNAPSHOT the real config before mocking (a factory that reads back through the
// mocked namespace would recurse into itself forever).
const cfg = { ...(await import('./config')) };
const cfgOverride: Record<string, number> = {
  'billing.auto_topup_min_amount_usd': 5,
  'billing.auto_topup_max_amount_usd': 2000,
  'billing.auto_topup_daily_cap_usd': 500,
  'billing.auto_topup_max_attempts_per_day': 6,
  'billing.auto_topup_cooldown_minutes': 15,
  'billing.order_ttl_hours': 72,
};
mock.module('./config', () => ({
  ...cfg,
  cfgBool: (k: string) => (k === 'flags.auto_topup' ? true : cfg.cfgBool(k)),
  cfgNumber: (k: string) => (k in cfgOverride ? cfgOverride[k] : cfg.cfgNumber(k)),
}));

const { sweepAutoTopups, recoverAutoTopup } = await import('./autoTopup');
const { createOrder, attachSession, getOrderBySession, markOrderState, expireStaleOrders } = await import('./billingOrders');
const { getAccount } = await import('./credits');

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let CARD_ID = '';

// Financial tables are NO ACTION on org_id since migration 0024, so a bare
// `DELETE FROM bauth_organization` now FAILS with 23503. Children must go first —
// deliberately, because the alternative is a hard org delete erasing the
// accounting record.
async function cleanup(pgc: ReturnType<typeof postgres>, org: string) {
  await pgc`DELETE FROM topup_attempts WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_orders WHERE org_id = ${org}`;
  await pgc`DELETE FROM credit_ledger WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_payment_methods WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_customers WHERE org_id = ${org}`;
  await pgc`DELETE FROM billing_notifications WHERE org_id = ${org}`;
  await pgc`DELETE FROM credit_accounts WHERE org_id = ${org}`;
  await pgc`DELETE FROM audit_events WHERE org_id = ${org}`;
  await pgc`DELETE FROM bauth_organization WHERE id = ${org}`;
}

/** Reset the org to: $1 balance, threshold $10, amount $50, one live card. */
async function reseed() {
  await pg!`DELETE FROM topup_attempts WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM credit_ledger WHERE org_id = ${ORG}`;
  await pg!`UPDATE credit_accounts SET balance_micros = ${1 * M}, auto_topup_enabled = true,
              auto_topup_threshold_micros = ${10 * M}, auto_topup_amount_micros = ${50 * M},
              auto_topup_payment_method_id = ${CARD_ID}, auto_topup_suspended_at = NULL,
              auto_topup_suspended_reason = NULL, negative_since = NULL
            WHERE org_id = ${ORG}`;
  await pg!`UPDATE billing_payment_methods SET detached_at = NULL WHERE id = ${CARD_ID}`;
  stripeState.piCreate = [];
  stripeState.piStatus = 'processing';
}

const attempts = async () =>
  (await pg!`SELECT id, state, charge_cents, credit_micros, stripe_payment_intent_id
               FROM topup_attempts WHERE org_id = ${ORG} ORDER BY created_at`) as any[];

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG}, 0, now())`;
  await pg`INSERT INTO billing_customers (org_id, stripe_customer_id, created_at)
           VALUES (${ORG}, ${'cus_int_' + ORG}, now())`;
  CARD_ID = 'pm_int_' + ORG;
  await pg`INSERT INTO billing_payment_methods
             (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, is_default, created_at)
           VALUES (${CARD_ID}, ${ORG}, ${'pmstripe_' + ORG}, ${'cus_int_' + ORG}, 'visa', '4242', 12, 2030, true, now())`;
});

afterAll(async () => {
  if (!pg) return;
  await cleanup(pg, ORG).catch((e) => console.warn('[int] cleanup failed:', e?.message));
  await pg.end();
});

// ── the one-in-flight guarantee, against the real index ───────────────────

dbTest('topup_attempts_one_inflight_idx EXISTS and is partial on (pending, processing)', async () => {
  const [idx] = (await pg!`
    SELECT indexdef FROM pg_indexes
     WHERE tablename = 'topup_attempts' AND indexname = 'topup_attempts_one_inflight_idx'
  `) as any[];
  expect(idx).toBeDefined();
  expect(idx.indexdef).toContain('UNIQUE');
  expect(idx.indexdef).toContain('org_id');
  expect(idx.indexdef.toLowerCase()).toContain('where');
  expect(idx.indexdef).toContain('pending');
  expect(idx.indexdef).toContain('processing');
});

dbTest('a raw second in-flight INSERT is refused by Postgres with 23505', async () => {
  await reseed();
  const ins = (id: string, st: string) => pg!`
    INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
      target_micros, charge_cents, credit_micros, stripe_idempotency_key, created_at, updated_at)
    VALUES (${id}, ${ORG}, ${st}, 0, ${10 * M}, ${60 * M}, 5900, ${59 * M}, ${'k_' + id}, now(), now())`;
  await ins('tua_int_a', 'pending');
  let code = '';
  try { await ins('tua_int_b', 'processing'); } catch (e: any) { code = e?.code ?? ''; }
  expect(code).toBe('23505');
  // ...and a TERMINAL attempt is exempt, so the org can top up again later.
  await pg!`UPDATE topup_attempts SET state = 'succeeded' WHERE id = 'tua_int_a'`;
  await ins('tua_int_c', 'pending');
  expect((await attempts()).length).toBe(2);
});

dbTest('a SECOND sweep while an attempt is in flight creates NO second PaymentIntent', async () => {
  await reseed();
  stripeState.piStatus = 'processing';          // Stripe has the charge; webhook not landed

  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  let rows = await attempts();
  expect(rows).toHaveLength(1);
  expect(rows[0].state).toBe('processing');

  // Age the attempt past the cooldown window so the ONLY thing that can stop the
  // second sweep is the in-flight index — otherwise this test would pass on the
  // cooldown guard and prove nothing about the constraint.
  await pg!`UPDATE topup_attempts SET created_at = now() - interval '90 minutes' WHERE org_id = ${ORG}`;

  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);   // THE assertion: still one charge
  rows = await attempts();
  expect(rows).toHaveLength(1);                   // and no second claim row
});

dbTest('after the in-flight attempt reaches a terminal state, a later sweep can charge again', async () => {
  await reseed();
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  // Terminal + past cooldown, balance still below threshold (the 'processing' PI
  // never granted) → the org is eligible again.
  await pg!`UPDATE topup_attempts SET state = 'failed', settled_at = now(),
              created_at = now() - interval '90 minutes' WHERE org_id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(2);
  expect((await attempts()).length).toBe(2);
});

// ── termination, end to end ───────────────────────────────────────────────

dbTest('a DEEPLY NEGATIVE balance is topped up to target and does NOT re-fire', async () => {
  await reseed();
  // balance −$100, threshold $500, amount $501 — the exact case a fixed-amount
  // design loops on forever ($401 is still below $500).
  await pg!`UPDATE credit_accounts SET balance_micros = ${-100 * M},
              auto_topup_threshold_micros = ${500 * M}, auto_topup_amount_micros = ${501 * M},
              negative_since = now() WHERE org_id = ${ORG}`;
  stripeState.piStatus = 'succeeded';
  // Raise the daily cap for THIS scenario so the termination property is what is
  // measured, not the cap clamp (the clamp has its own test below).
  cfgOverride['billing.auto_topup_daily_cap_usd'] = 5000;

  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  const rows = await attempts();
  expect(rows[0].state).toBe('succeeded');

  const acct = await getAccount(ORG);
  // target = 500 + 501 = 1001; want = 1001 − (−100) = 1101 → clamped to the $2000
  // max? No: 1101 < 2000, so the full shortfall is charged.
  expect(stripeState.piCreate[0].args.amount).toBe(110_100);
  expect(acct.balanceMicros).toBe(-100 * M + 110_100 * 10_000);
  expect(acct.balanceMicros).toBeGreaterThanOrEqual(500 * M);   // above threshold
  expect(acct.negativeSince).toBeNull();                        // grace clock cleared

  // Age past cooldown and sweep again: the org must no longer be a candidate.
  await pg!`UPDATE topup_attempts SET created_at = now() - interval '90 minutes' WHERE org_id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);                 // NO re-fire
  cfgOverride['billing.auto_topup_daily_cap_usd'] = 500;
});

dbTest('the daily cap is an ABSOLUTE bound on money, applied against real succeeded rows', async () => {
  await reseed();
  stripeState.piStatus = 'succeeded';
  // Want $1101, cap $500 → charge exactly the $500 headroom, never suspend.
  await pg!`UPDATE credit_accounts SET balance_micros = ${-100 * M},
              auto_topup_threshold_micros = ${500 * M}, auto_topup_amount_micros = ${501 * M}
            WHERE org_id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  expect(stripeState.piCreate[0].args.amount).toBe(50_000);

  // Cap now fully consumed by a real 'succeeded' row. Past cooldown, the next
  // sweep must not charge a cent more — and must not suspend either: the cap is
  // a pause that lifts itself as the rolling window moves.
  await pg!`UPDATE topup_attempts SET created_at = now() - interval '90 minutes' WHERE org_id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(1);
  const [acct] = (await pg!`SELECT auto_topup_suspended_at FROM credit_accounts WHERE org_id = ${ORG}`) as any[];
  expect(acct.auto_topup_suspended_at).toBeNull();

  // Once that charge ages out of the 24h window, charging resumes with no action.
  await pg!`UPDATE topup_attempts SET created_at = now() - interval '25 hours' WHERE org_id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(2);
});

dbTest('the granted credit equals the charge EXACTLY, in one ledger row keyed on the attempt', async () => {
  await reseed();
  stripeState.piStatus = 'succeeded';
  await sweepAutoTopups();
  const [a] = await attempts();
  const rows = (await pg!`
    SELECT amount_micros, type, idempotency_key, external_ref, balance_after_micros
      FROM credit_ledger WHERE org_id = ${ORG}
  `) as any[];
  expect(rows).toHaveLength(1);
  expect(rows[0].type).toBe('topup');
  expect(rows[0].idempotency_key).toBe(`topup:${a.id}`);
  expect(Number(rows[0].amount_micros)).toBe(stripeState.piCreate[0].args.amount * 10_000);
  expect(Number(rows[0].amount_micros)).toBe(Number(a.credit_micros));
});

dbTest('a replayed grant for the same attempt is a ledger NO-OP (real UNIQUE, real balance)', async () => {
  await reseed();
  stripeState.piStatus = 'succeeded';
  await sweepAutoTopups();
  const balance1 = (await getAccount(ORG)).balanceMicros;
  const [a] = await attempts();

  // Simulate the webhook landing after the sweep already granted.
  const { reconcileTopupSucceeded } = await import('./autoTopup');
  await reconcileTopupSucceeded({ id: a.stripe_payment_intent_id, metadata: { topup_attempt_id: a.id, org_id: ORG } }, 'evt_replay');

  expect((await getAccount(ORG)).balanceMicros).toBe(balance1);   // unchanged
  const rows = (await pg!`SELECT count(*)::int AS n FROM credit_ledger WHERE org_id = ${ORG}`) as any[];
  expect(rows[0].n).toBe(1);
});

// ── suspension + recovery release the slot ────────────────────────────────

dbTest('a detached card suspends instead of charging, and recovery re-arms + frees the slot', async () => {
  await reseed();
  await pg!`UPDATE billing_payment_methods SET detached_at = now() WHERE id = ${CARD_ID}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(0);
  let [acct] = (await pg!`SELECT auto_topup_suspended_reason FROM credit_accounts WHERE org_id = ${ORG}`) as any[];
  expect(acct.auto_topup_suspended_reason).toBe('saved card removed');

  // Wedge an attempt in requires_action so the in-flight slot is occupied, then
  // recover: the suspension clears AND the stuck row is canceled, or the org could
  // never top up again even with a fresh card.
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
              target_micros, charge_cents, credit_micros, stripe_idempotency_key, created_at, updated_at)
            VALUES (${'tua_sca_' + ORG}, ${ORG}, 'requires_action', 0, ${10 * M}, ${60 * M}, 5900, ${59 * M},
                    ${'k_sca_' + ORG}, now(), now())`;
  const rec = await recoverAutoTopup(ORG);
  expect(rec.canceled).toBe(1);
  [acct] = (await pg!`SELECT auto_topup_suspended_at, auto_topup_suspended_reason FROM credit_accounts WHERE org_id = ${ORG}`) as any[];
  expect(acct.auto_topup_suspended_at).toBeNull();
  expect(acct.auto_topup_suspended_reason).toBeNull();
  // The slot is genuinely free: a fresh in-flight INSERT now succeeds.
  await pg!`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
              target_micros, charge_cents, credit_micros, stripe_idempotency_key, created_at, updated_at)
            VALUES (${'tua_free_' + ORG}, ${ORG}, 'pending', 0, ${10 * M}, ${60 * M}, 5900, ${59 * M},
                    ${'k_free_' + ORG}, now(), now())`;
});

dbTest('an INTERNAL org is never a candidate', async () => {
  await reseed();
  await pg!`UPDATE bauth_organization SET metadata = ${pg!.json({ internal: 'true' })} WHERE id = ${ORG}`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(0);
  await pg!`UPDATE bauth_organization SET metadata = NULL WHERE id = ${ORG}`;
});

dbTest('a TOMBSTONED org is never charged again', async () => {
  await reseed();
  await pg!`INSERT INTO org_tombstones (org_id, deleted_at) VALUES (${ORG}, now())
            ON CONFLICT (org_id) DO NOTHING`;
  await sweepAutoTopups();
  expect(stripeState.piCreate).toHaveLength(0);
  await pg!`DELETE FROM org_tombstones WHERE org_id = ${ORG}`;
});

// ── billing_orders against real SQL ───────────────────────────────────────

dbTest('createOrder → attachSession → lookup, with the quote intact', async () => {
  const o = await createOrder({
    orgId: ORG, packId: 'pro', quotedChargeCents: 5000, quotedCreditMicros: 60 * M,
    packSnapshot: { id: 'pro', usd: 50, bonus_pct: 20 }, createdBy: 'u_int',
  });
  expect(o.quotedCreditMicros).toBe(60 * M);
  expect(o.state).toBe('quoted');
  await attachSession(o.id, 'cs_int_1');
  const found = await getOrderBySession('cs_int_1');
  expect(found!.id).toBe(o.id);
  expect(found!.quotedChargeCents).toBe(5000);
  expect(found!.packSnapshot).toEqual({ id: 'pro', usd: 50, bonus_pct: 20 });
  await pg!`DELETE FROM billing_orders WHERE id = ${o.id}`;
});

dbTest('the order state machine cannot run backwards (real UPDATE ... WHERE state IN)', async () => {
  const o = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  expect(await markOrderState(o.id, 'paid')).toBe(true);
  expect(await markOrderState(o.id, 'granted')).toBe(true);
  expect(await markOrderState(o.id, 'paid')).toBe(false);      // no going back
  expect(await markOrderState(o.id, 'refunded')).toBe(true);
  expect(await markOrderState(o.id, 'granted')).toBe(false);    // refunded is sticky
  const [row] = (await pg!`SELECT state FROM billing_orders WHERE id = ${o.id}`) as any[];
  expect(row.state).toBe('refunded');
  await pg!`DELETE FROM billing_orders WHERE id = ${o.id}`;
});

dbTest('expireStaleOrders marks only stale QUOTED rows (make_interval + the state filter)', async () => {
  const stale = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  const fresh = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  const paid = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  await markOrderState(paid.id, 'paid');
  await pg!`UPDATE billing_orders SET created_at = now() - interval '100 hours' WHERE id IN (${stale.id}, ${paid.id})`;

  const n = await expireStaleOrders();
  expect(n).toBeGreaterThanOrEqual(1);
  const rows = (await pg!`SELECT id, state FROM billing_orders WHERE id IN (${stale.id}, ${fresh.id}, ${paid.id})`) as any[];
  const byId = Object.fromEntries(rows.map((r: any) => [r.id, r.state]));
  expect(byId[stale.id]).toBe('expired');
  expect(byId[fresh.id]).toBe('quoted');
  expect(byId[paid.id]).toBe('paid');          // a PAID order is never expired
  await pg!`DELETE FROM billing_orders WHERE org_id = ${ORG}`;
});

dbTest('one session id maps to at most one order (the UNIQUE is real)', async () => {
  const a = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  const b = await createOrder({ orgId: ORG, packId: 'p', quotedChargeCents: 1000, quotedCreditMicros: 10 * M });
  await attachSession(a.id, 'cs_int_unique');
  let code = '';
  try {
    await pg!`UPDATE billing_orders SET stripe_session_id = 'cs_int_unique' WHERE id = ${b.id}`;
  } catch (e: any) { code = e?.code ?? ''; }
  expect(code).toBe('23505');
  await pg!`DELETE FROM billing_orders WHERE org_id = ${ORG}`;
});
