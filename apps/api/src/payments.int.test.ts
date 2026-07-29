// The payments list, against a REAL Postgres.
//
// WHY THIS FILE IS AN INTEGRATION TEST AND NOT A MOCKED ONE. Everything worth
// getting wrong here is IN the SQL: a payment is identified by three different
// ids depending on which deploy granted it, clawbacks are attributed through
// JSONB metadata rather than a foreign key, and the sums have to be SIGNED so a
// won chargeback nets back out. Mocking db.execute() would assert that the
// strings I wrote are the strings I wrote. This is exactly the shape of the P0
// documented in refunds.identity.int.test.ts, where every mocked test passed
// while production matched `external_ref = pi_…` against rows filed under `cs_…`.
//
// What is pinned:
//   • a purchase filed under the PI is found, and so is a legacy one filed under
//     the SESSION id, and so is one reachable only through metadata.order_id;
//   • a PARTIAL refund reads partially_refunded and leaves net credit behind;
//   • a full refund reads refunded;
//   • a chargeback we WON nets to zero — 'disputed', but nothing refunded;
//   • a top-up resolves the attempt that charged the card;
//   • the org filter and the count agree with the rows.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/payments.int.test.ts

import { expect, beforeAll, afterAll } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';
import { listPayments, getPayment, getPaymentClawbacks } from './payments';

let pg: ReturnType<typeof postgres> | null = null;
let ORG = '';
let OTHER = '';
// Orgs created inside a test rather than in beforeAll; torn down alongside the rest.
const BURIED: string[] = [];

let seq = 0;
const lid = () => `cl_pay_${process.pid}_${Date.now().toString(36)}_${seq++}`;

/** A credit_ledger row, written exactly as the webhook writes one. */
async function ledger(row: {
  org?: string;
  type: 'purchase' | 'topup' | 'refund' | 'dispute';
  micros: number;
  cashCents?: number | null;
  externalRef?: string | null;
  metadata?: Record<string, unknown>;
  key: string;
  ageMinutes?: number;
}): Promise<string> {
  const id = lid();
  await pg!`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                               description, idempotency_key, external_ref, cash_delta_cents,
                               metadata, created_at)
    VALUES (${id}, ${row.org ?? ORG}, ${row.micros}, 0, ${row.type}, ${row.type},
            ${row.key}, ${row.externalRef ?? null}, ${row.cashCents ?? null},
            ${pg!.json((row.metadata ?? {}) as any)},
            now() - make_interval(mins => ${row.ageMinutes ?? 0}))`;
  return id;
}

async function order(o: { id: string; session: string; chargeCents: number; creditMicros: number; state: string }) {
  await pg!`
    INSERT INTO billing_orders (id, org_id, stripe_session_id, pack_id, quoted_charge_cents,
                                quoted_credit_micros, currency, state, created_at, updated_at)
    VALUES (${o.id}, ${ORG}, ${o.session}, 'pack_test', ${o.chargeCents}, ${o.creditMicros},
            'usd', ${o.state}, now(), now())`;
}

// Ids are fixed per run so the assertions can name them.
const PI_BONUS = 'pi_int_bonus';       // $500 charge → $600 credit, half refunded
const CS_BONUS = 'cs_int_bonus';
const BO_BONUS = 'bo_int_bonus';
const PI_LEGACY = 'pi_int_legacy';     // granted by the OLD deploy: external_ref = cs_
const CS_LEGACY = 'cs_int_legacy';
const PI_FULL = 'pi_int_full';         // fully refunded
const PI_WON = 'pi_int_won';           // chargeback withdrawn then reinstated
const PI_TOPUP = 'pi_int_topup';       // auto top-up, untouched
const ATTEMPT = 'tua_int_topup';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  OTHER = await makeOrg(pg);

  // 1. A BONUS pack: $500 cash bought $600 of credit, then half the cash went
  //    back. The clawback is credit-denominated, so it takes $300 of credit for
  //    $250 of cash — the exact asymmetry the list must not flatten.
  await order({ id: BO_BONUS, session: CS_BONUS, chargeCents: 50_000, creditMicros: 600_000_000, state: 'refunded' });
  await ledger({
    type: 'purchase', micros: 600_000_000, cashCents: 50_000, externalRef: PI_BONUS, key: 'evt:int_bonus',
    metadata: { payment_intent: PI_BONUS, checkout_session: CS_BONUS, order_id: BO_BONUS, pack_id: 'pack_test' },
    ageMinutes: 60,
  });
  await ledger({
    type: 'refund', micros: -300_000_000, cashCents: -25_000, externalRef: 're_int_bonus', key: 'refund:re_int_bonus',
    metadata: { payment_intent: PI_BONUS, checkout_session: CS_BONUS, order_id: BO_BONUS, refund: 're_int_bonus' },
    ageMinutes: 30,
  });

  // 2. LEGACY: granted before the webhook filed purchases under the PI, so its
  //    external_ref is the SESSION id and metadata carries no payment_intent.
  //    Reachable only through the session — the exact row shape that made a
  //    refunded customer keep every credit once.
  await ledger({
    type: 'purchase', micros: 100_000_000, cashCents: 10_000, externalRef: CS_LEGACY, key: 'evt:int_legacy',
    metadata: { checkout_session: CS_LEGACY }, ageMinutes: 120,
  });

  // 3. Fully refunded: cash out == cash in.
  await ledger({
    type: 'purchase', micros: 20_000_000, cashCents: 2_000, externalRef: PI_FULL, key: 'evt:int_full',
    metadata: { payment_intent: PI_FULL }, ageMinutes: 90,
  });
  await ledger({
    type: 'refund', micros: -20_000_000, cashCents: -2_000, externalRef: 're_int_full', key: 'refund:re_int_full',
    metadata: { payment_intent: PI_FULL }, ageMinutes: 45,
  });

  // 4. A chargeback we WON: withdrawn, then reinstated. Signed sums must net
  //    these to zero — the payment is 'disputed' but NOTHING is refunded.
  await ledger({
    type: 'purchase', micros: 30_000_000, cashCents: 3_000, externalRef: PI_WON, key: 'evt:int_won',
    metadata: { payment_intent: PI_WON }, ageMinutes: 100,
  });
  await ledger({
    type: 'dispute', micros: -30_000_000, cashCents: -3_000, externalRef: 'dp_int_won', key: 'dispute:dp_int_won:withdrawn',
    metadata: { payment_intent: PI_WON, kind: 'withdrawn' }, ageMinutes: 80,
  });
  await ledger({
    type: 'dispute', micros: 30_000_000, cashCents: 3_000, externalRef: 'dp_int_won', key: 'dispute:dp_int_won:reinstated',
    metadata: { payment_intent: PI_WON, kind: 'reinstated' }, ageMinutes: 70,
  });

  // 5. An auto top-up, untouched, with the attempt row that charged the card.
  await pg`INSERT INTO topup_attempts (id, org_id, state, trigger_balance_micros, threshold_micros,
                                       target_micros, charge_cents, credit_micros,
                                       stripe_payment_intent_id, stripe_idempotency_key,
                                       payment_method_id, created_at, updated_at)
           VALUES (${ATTEMPT}, ${ORG}, 'succeeded', 0, 5000000, 55000000, 5500, 55000000,
                   ${PI_TOPUP}, ${'topup_' + ATTEMPT}, 'pm_int_card', now(), now())`;
  await ledger({
    type: 'topup', micros: 55_000_000, cashCents: 5_500, externalRef: PI_TOPUP, key: `topup:${ATTEMPT}`,
    metadata: { payment_intent: PI_TOPUP, topup_attempt_id: ATTEMPT }, ageMinutes: 10,
  });

  // 6. A payment belonging to a DIFFERENT org — the org filter must exclude it,
  //    and its clawbacks must never be attributed to ORG's payments.
  await ledger({
    org: OTHER, type: 'purchase', micros: 10_000_000, cashCents: 1_000,
    externalRef: 'pi_int_other', key: 'evt:int_other', metadata: { payment_intent: 'pi_int_other' }, ageMinutes: 5,
  });
});

afterAll(async () => {
  if (!pg) return;
  await cleanupOrg(pg, ORG);
  await cleanupOrg(pg, OTHER);
  for (const id of BURIED) await cleanupOrg(pg, id);
  await pg.end();
});

const byPi = (rows: any[], pi: string) => rows.find((r) => r.payment_intent === pi);

dbTest('a bonus pack half-refunded: credit clawback is NOT the cash refunded', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  const r = byPi(rows, PI_BONUS);
  expect(r, 'the bonus-pack purchase must appear').toBeTruthy();
  expect(r.cash_cents).toBe(50_000);
  expect(r.credit_micros).toBe(600_000_000);
  // $250 of cash back, $300 of credit taken. Flattening these to one number is
  // the bug that left $100 of free credit behind on every refunded bonus pack.
  expect(r.refunded_cents).toBe(25_000);
  expect(r.clawed_back_micros).toBe(300_000_000);
  expect(r.net_credit_micros).toBe(300_000_000);
  expect(r.state).toBe('partially_refunded');
  expect(r.refundable_cents_estimate).toBe(25_000);
  expect(r.order_id).toBe(BO_BONUS);
  expect(r.checkout_session).toBe(CS_BONUS);
});

dbTest('a LEGACY purchase filed under the session id is still found', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  // No metadata.payment_intent at all: the identity has to come off external_ref,
  // and the cs_ prefix has to route it to checkout_session, not payment_intent.
  const r: any = rows.find((x: any) => x.checkout_session === CS_LEGACY);
  expect(r, 'a purchase granted by the older deploy must still be listed').toBeTruthy();
  expect(r.payment_intent).toBeNull();
  expect(r.cash_cents).toBe(10_000);
  expect(r.state).toBe('settled');
});

dbTest('a fully refunded payment reads refunded, with nothing left to refund', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  const r = byPi(rows, PI_FULL);
  expect(r.state).toBe('refunded');
  expect(r.refunded_cents).toBe(2_000);
  expect(r.net_credit_micros).toBe(0);
  expect(r.refundable_cents_estimate).toBe(0);
});

dbTest('a chargeback we WON nets to zero — disputed, but not refunded', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  const r = byPi(rows, PI_WON);
  // THE signed-sum assertion. Summing magnitudes would report 6000¢ refunded on
  // a 3000¢ charge and brand every won dispute permanently refunded.
  expect(r.refunded_cents).toBe(0);
  expect(r.clawed_back_micros).toBe(0);
  expect(r.net_credit_micros).toBe(30_000_000);
  expect(r.dispute_rows).toBe(2);
  // 'disputed' still wins the label: the history is the fact an operator needs.
  expect(r.state).toBe('disputed');
});

dbTest('a top-up resolves the attempt that charged the card', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  const r = byPi(rows, PI_TOPUP);
  expect(r.type).toBe('topup');
  expect(r.attempt_id).toBe(ATTEMPT);
  expect(r.payment_method_id).toBe('pm_int_card');
  expect(r.state).toBe('settled');
});

dbTest('the org filter scopes rows AND the total together', async () => {
  const mine = await listPayments({ limit: 100, offset: 0, orgId: ORG });
  expect(mine.rows.every((r: any) => r.org_id === ORG)).toBe(true);
  expect(mine.total).toBe(mine.rows.length);
  expect(mine.rows.length).toBe(5);        // bonus, legacy, full, won, topup

  const other = await listPayments({ limit: 100, offset: 0, orgId: OTHER });
  expect(other.rows.length).toBe(1);
  // The other org's payment must not have absorbed any of ORG's clawbacks.
  expect(other.rows[0].refunded_cents).toBe(0);
});

dbTest('search matches on org id and on every payment id', async () => {
  for (const q of [ORG, PI_BONUS, CS_BONUS, BO_BONUS]) {
    const { rows } = await listPayments({ limit: 100, offset: 0, q });
    expect(rows.length, `search "${q}" must match something`).toBeGreaterThan(0);
    expect(rows.every((r: any) => r.org_id === ORG)).toBe(true);
  }
});

dbTest('the state filter agrees with the state each row displays', async () => {
  const { rows } = await listPayments({ limit: 100, offset: 0, orgId: ORG, state: 'partially_refunded' });
  expect(rows.length).toBe(1);
  expect(rows[0].payment_intent).toBe(PI_BONUS);
  expect(rows.every((r: any) => r.state === 'partially_refunded')).toBe(true);
});

dbTest('the state filter reaches rows OLDER than any fetch window, and totals them', async () => {
  // The filter used to be applied in JS over an over-fetched window of
  // `min(2000, (limit + offset) * 8 + 200)` rows, so anything past it was
  // silently invisible AND the reported total was the count of matches inside
  // the window rather than the real one.
  //
  // The numbers here are chosen to land BEYOND that window rather than merely
  // look like a lot: at limit=5/offset=0 the old window was 5*8+200 = 240 rows,
  // so the needle is buried under 300 newer non-matching payments. A smaller
  // fixture would have passed under the old code too and proved nothing.
  const BURY = 300;
  const buried = await makeOrg(pg!);
  BURIED.push(buried);
  // Bulk-inserted: 600 round trips would dominate the suite's runtime.
  await pg!`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                               description, idempotency_key, external_ref, cash_delta_cents,
                               metadata, created_at)
    SELECT 'cl_bury_p_' || i, ${buried}, 1000000, 0, 'purchase', 'purchase',
           'bury:' || i, 'pi_bury_' || i, 100,
           jsonb_build_object('payment_intent', 'pi_bury_' || i),
           now() - make_interval(mins => i)
      FROM generate_series(1, ${BURY}) AS i`;
  await pg!`
    INSERT INTO credit_ledger (id, org_id, amount_micros, balance_after_micros, type,
                               description, idempotency_key, external_ref, cash_delta_cents,
                               metadata, created_at)
    SELECT 'cl_bury_r_' || i, ${buried}, -1000000, 0, 'refund', 'refund',
           'bury:re:' || i, 're_bury_' || i, -100,
           jsonb_build_object('payment_intent', 'pi_bury_' || i),
           now() - make_interval(mins => i)
      FROM generate_series(1, ${BURY}) AS i`;
  // The needle: the OLDEST payment, and the only untouched one.
  await ledger({
    org: buried, type: 'purchase', micros: 9_000_000, cashCents: 900,
    externalRef: 'pi_bury_needle', key: 'bury:needle',
    metadata: { payment_intent: 'pi_bury_needle' }, ageMinutes: 60_000,
  });

  const res = await listPayments({ limit: 5, offset: 0, orgId: buried, state: 'settled' });
  expect(res.total).toBe(1);                       // the REAL count, not a window's
  expect(res.rows.length).toBe(1);
  expect(res.rows[0].payment_intent).toBe('pi_bury_needle');
  expect(res.rows[0].state).toBe('settled');

  // …and the complementary filter pages correctly over all 300, including the
  // last page — which the old shape could not reach either.
  const refunded = await listPayments({ limit: 5, offset: 0, orgId: buried, state: 'refunded' });
  expect(refunded.total).toBe(BURY);
  expect(refunded.rows.length).toBe(5);
  expect(refunded.rows.every((r: any) => r.state === 'refunded')).toBe(true);
  const last = await listPayments({ limit: 5, offset: BURY - 5, orgId: buried, state: 'refunded' });
  expect(last.rows.length).toBe(5);
  expect(last.total).toBe(BURY);
  expect(last.rows.every((r: any) => r.state === 'refunded')).toBe(true);
});

dbTest('getPayment resolves by ledger id, PI, and session id alike', async () => {
  const byPiRow = await getPayment(PI_BONUS);
  expect(byPiRow?.payment_intent).toBe(PI_BONUS);
  const bySession = await getPayment(CS_BONUS);
  expect(bySession?.ledger_id).toBe(byPiRow!.ledger_id);
  const byLedger = await getPayment(byPiRow!.ledger_id);
  expect(byLedger?.ledger_id).toBe(byPiRow!.ledger_id);
  expect(await getPayment('pi_does_not_exist')).toBeNull();
});

dbTest('clawback history lists only THIS payment’s reversals', async () => {
  const p = await getPayment(PI_BONUS);
  const rows = await getPaymentClawbacks(p!);
  expect(rows.length).toBe(1);
  expect(rows[0].type).toBe('refund');
  expect(rows[0].amount_micros).toBe(-300_000_000);
  expect(rows[0].cash_delta_cents).toBe(-25_000);

  // The won dispute's TWO rows both belong to their own payment, and neither
  // leaks into the bonus pack's history.
  const won = await getPayment(PI_WON);
  const wonRows = await getPaymentClawbacks(won!);
  expect(wonRows.length).toBe(2);
  expect(wonRows.map((r: any) => r.kind).sort()).toEqual(['reinstated', 'withdrawn']);
});
