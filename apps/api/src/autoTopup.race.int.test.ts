// Auto top-up — CONCURRENCY. Two sweeps, one org, real Postgres.
//
// The partial unique index topup_attempts_one_inflight_idx only forbids two
// SIMULTANEOUS in-flight attempts. It says nothing about a worker that read its
// eligibility BEFORE another worker's charge settled and inserts its claim AFTER:
// by then the index slot is free again, so the stale worker charges a second time
// for a shortfall that is already funded, and its stale rolling-24h counters let
// the pair jointly blow through billing.auto_topup_daily_cap_usd.
//
// Every test here drives the real row lock against a real database. Stripe is the
// only mocked dependency; ./credits is passed through to the real implementation
// except for a GATE on getAccount, which is how a second process's read/claim
// window is reproduced deterministically inside one process.
//
// Run: bun test src/autoTopup.race.int.test.ts

import { expect, beforeAll, afterAll, mock } from 'bun:test';
import type postgres from 'postgres';
import { dbTest, intPg, DB_READY } from './test/integration';
import { makeOrg, cleanupOrg } from './test/factories';

const M = 1_000_000;

let ORG = '';

// ── Stripe: recorded, never networked ─────────────────────────────────────
const stripeState: any = {
  piCreate: [] as any[],
  piStatus: 'succeeded' as string,
  onCreate: null as null | ((args: any, opts: any) => Promise<void>),
};

/** Only the PaymentIntents this suite's org caused. The dev DB may hold others. */
const piForOrg = () => stripeState.piCreate.filter((c: any) => c.args?.metadata?.org_id === ORG);

// topup_attempts.stripe_payment_intent_id is globally UNIQUE, so a fake id must be
// unique per RUN: a run that aborts before afterAll leaves its rows behind, and a
// fixed pi_1 would then make every later run fail on 23505 instead of on its own
// assertions.
const RUN = `${process.pid}_${Date.now().toString(36)}`;

mock.module('./stripe', () => ({
  billingConfigured: () => true,
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => {
        stripeState.piCreate.push({ args, opts });
        if (stripeState.onCreate) await stripeState.onCreate(args, opts);
        return { id: `pi_race_${RUN}_${stripeState.piCreate.length}`, status: stripeState.piStatus };
      },
      retrieve: async (id: string) => ({ id, status: stripeState.piStatus }),
      list: async () => ({ data: [] }),
    },
    paymentMethods: { detach: async (id: string) => ({ id }) },
  }),
}));

// SNAPSHOT before mocking (a factory reading back through the mocked namespace
// would recurse into itself forever).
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
  cfgBool: (k: string) => (k === 'flags.auto_topup' ? true : cfg.cfgBool(k)),
  cfgNumber: (k: string) => (k in cfgOverride ? cfgOverride[k] : cfg.cfgNumber(k)),
}));

// ── the gate ──────────────────────────────────────────────────────────────
// A worker that has ALREADY read its eligibility but has not yet claimed. Real
// deployments get here for free: two CP processes (blue-green overlap, a leader
// failover, a stalled old leader waking up) each run the sweep on their own event
// loop, so one can sit between its read and its INSERT while the other completes
// an entire charge. Arming the gate reproduces that interleaving exactly, and
// deterministically, with one process.
const gate: any = {
  armed: false,
  reached: null as null | Promise<void>,
  _reachedResolve: null as null | (() => void),
  _held: null as null | Promise<void>,
  _release: null as null | (() => void),
  fired: false,
};

function armGate() {
  gate.armed = true;
  gate.fired = false;
  gate.reached = new Promise<void>((r) => { gate._reachedResolve = r; });
  gate._held = new Promise<void>((r) => { gate._release = r; });
}
function releaseGate() { gate._release?.(); }

const realCredits = { ...(await import('./credits')) };
mock.module('./credits', () => ({
  ...realCredits,
  // Reads through to the REAL account, then (once, for this suite's org) parks the
  // caller holding that snapshot.
  getAccount: async (orgId: string) => {
    const acct = await realCredits.getAccount(orgId);
    if (gate.armed && orgId === ORG) {
      gate.armed = false;
      gate.fired = true;
      gate._reachedResolve?.();
      await gate._held;              // resumes carrying the STALE snapshot
    }
    return acct;
  },
}));

const { sweepAutoTopups } = await import('./autoTopup');

let pg: ReturnType<typeof postgres> | null = null;
let CARD_ID = '';

beforeAll(async () => {
  if (!DB_READY) return;
  pg = intPg();
  ORG = await makeOrg(pg);
  await pg`INSERT INTO credit_accounts (org_id, balance_micros, updated_at) VALUES (${ORG}, 0, now())`;
  await pg`INSERT INTO billing_customers (org_id, stripe_customer_id, created_at)
           VALUES (${ORG}, ${'cus_race_' + ORG}, now())`;
  CARD_ID = 'pm_race_' + ORG;
  await pg`INSERT INTO billing_payment_methods
             (id, org_id, stripe_payment_method_id, stripe_customer_id, brand, last4, exp_month, exp_year, is_default, created_at)
           VALUES (${CARD_ID}, ${ORG}, ${'pmstripe_' + ORG}, ${'cus_race_' + ORG}, 'visa', '4242', 12, 2030, true, now())`;
});

afterAll(async () => {
  if (!pg) return;
  // A suspended top-up writes an audit row, and audit_events references the org
  // with NO ACTION — cleanupOrg() does not cover it, so the org DELETE would fail
  // with 23503 and leak an auto-topup-ENABLED fixture into the dev DB, where the
  // next suite's sweep would happily pick it up as a candidate.
  await pg`DELETE FROM audit_events WHERE org_id = ${ORG}`.catch(() => {});
  await cleanupOrg(pg, ORG).catch((e) => console.warn('[race] cleanup failed:', e?.message));
  await pg.end();
});

/** balance $1, threshold $10, amount $50, one live card, no history. */
async function reseed(over: { balance?: number; threshold?: number; amount?: number } = {}) {
  await pg!`DELETE FROM topup_attempts WHERE org_id = ${ORG}`;
  await pg!`DELETE FROM credit_ledger WHERE org_id = ${ORG}`;
  await pg!`UPDATE credit_accounts SET balance_micros = ${over.balance ?? 1 * M}, auto_topup_enabled = true,
              auto_topup_threshold_micros = ${over.threshold ?? 10 * M},
              auto_topup_amount_micros = ${over.amount ?? 50 * M},
              auto_topup_payment_method_id = ${CARD_ID}, auto_topup_suspended_at = NULL,
              auto_topup_suspended_reason = NULL, negative_since = NULL
            WHERE org_id = ${ORG}`;
  stripeState.piCreate = [];
  stripeState.piStatus = 'succeeded';
  stripeState.onCreate = null;
}

const attempts = async () =>
  (await pg!`SELECT id, state, charge_cents, credit_micros FROM topup_attempts
              WHERE org_id = ${ORG} ORDER BY created_at`) as any[];

const topupLedger = async () =>
  (await pg!`SELECT id, amount_micros FROM credit_ledger
              WHERE org_id = ${ORG} AND type = 'topup' ORDER BY created_at`) as any[];

const chargedCents = () => piForOrg().reduce((n: number, c: any) => n + c.args.amount, 0);

// ── the interleaving ──────────────────────────────────────────────────────

dbTest('a worker that read BEFORE another settled cannot charge a second time', async () => {
  await reseed();

  // Worker B: enters the sweep, reads balance $1 (below the $10 threshold), and
  // parks there — exactly where a second CP process sits between its read and its
  // claim INSERT.
  armGate();
  const workerB = sweepAutoTopups();
  await gate.reached;
  expect(gate.fired).toBe(true);

  // Worker A: a COMPLETE cycle while B holds its stale snapshot. Charges, grants,
  // marks the attempt succeeded — which frees the one-in-flight index slot.
  await sweepAutoTopups();
  expect(piForOrg()).toHaveLength(1);
  let rows = await attempts();
  expect(rows).toHaveLength(1);
  expect(rows[0].state).toBe('succeeded');

  // B resumes. Its snapshot says "balance $1, no attempts, $0 charged today"; the
  // database says otherwise, and the index no longer blocks anything.
  releaseGate();
  await workerB;

  expect(piForOrg()).toHaveLength(1);                  // THE assertion: ONE charge
  expect(await topupLedger()).toHaveLength(1);         // and ONE grant
  rows = await attempts();
  expect(rows.filter((r: any) => r.state === 'succeeded')).toHaveLength(1);
});

dbTest('two concurrent sweeps cannot jointly exceed the daily cap', async () => {
  // Wants $1101 against a $500/day cap: A charges exactly the $500 headroom and
  // lands at −$100 + $500 = $400, still under the $500 threshold, so B is not
  // saved by the balance re-read — only by a fresh read of the rolling money cap.
  await reseed({ balance: -100 * M, threshold: 500 * M, amount: 501 * M });

  armGate();
  const workerB = sweepAutoTopups();
  await gate.reached;
  expect(gate.fired).toBe(true);                       // B really is parked mid-decision

  await sweepAutoTopups();
  expect(piForOrg()).toHaveLength(1);
  expect(piForOrg()[0].args.amount).toBe(50_000);      // the whole cap, in one go

  // Age A's attempt past the cooldown window so the ONLY thing that can stop B is
  // a fresh read of charged-in-24h — otherwise this would pass on the cooldown
  // guard and prove nothing about the cap.
  await pg!`UPDATE topup_attempts SET created_at = now() - interval '90 minutes' WHERE org_id = ${ORG}`;

  releaseGate();
  await workerB;

  expect(chargedCents()).toBeLessThanOrEqual(50_000);  // THE assertion: the cap holds
  expect(piForOrg()).toHaveLength(1);
});

dbTest('a stale worker BLOCKS on the account row lock and then sees the new balance', async () => {
  // The interleaving above proves the outcome; this proves the mechanism. A worker
  // whose claim opens while another transaction holds the row must wait for that
  // transaction, and read its result — not skip past it.
  await reseed();

  armGate();
  const workerB = sweepAutoTopups();
  await gate.reached;

  // Another connection holds credit_accounts for this org and funds the account
  // inside that transaction — exactly the shape of a settling charge.
  // `commit` stays null until the holding transaction has actually taken the lock
  // AND written the new balance — releasing B before that would race B's claim
  // against the holder instead of testing the lock.
  let commit: (() => void) | null = null;
  const holder = pg!.begin(async (t: any) => {
    await t`SELECT 1 FROM credit_accounts WHERE org_id = ${ORG} FOR UPDATE`;
    await t`UPDATE credit_accounts SET balance_micros = ${500 * M} WHERE org_id = ${ORG}`;
    await new Promise<void>((r) => { commit = r; });
  });
  while (!commit) await Bun.sleep(5);

  releaseGate();                                      // B proceeds to its claim...
  let chargedWhileBlocked = -1;
  try {
    await Bun.sleep(200);                             // ...and must be parked on the lock
    chargedWhileBlocked = piForOrg().length;
  } finally {
    (commit as () => void)();                         // never leave the row locked, even on failure
    await holder;
  }
  await workerB;
  expect(chargedWhileBlocked).toBe(0);                // NOT charging on its stale read
  expect(piForOrg()).toHaveLength(0);                 // B read $500 under the lock: no charge
  expect(await attempts()).toHaveLength(0);           // and never claimed a slot
});

dbTest('the per-org row lock is NOT held across the Stripe call', async () => {
  await reseed();

  let lockDuringCharge = '';
  let attemptVisibleDuringCharge = 0;
  stripeState.onCreate = async () => {
    // A SEPARATE connection. If the claim transaction were still open around the
    // network call, NOWAIT would raise 55P03 (lock_not_available) here — one slow
    // Stripe call would then block every other billing write for that org.
    try {
      await pg!.begin(async (t: any) => {
        await t`SELECT 1 FROM credit_accounts WHERE org_id = ${ORG} FOR UPDATE NOWAIT`;
      });
      lockDuringCharge = 'free';
    } catch (e: any) {
      lockDuringCharge = e?.code === '55P03' ? 'held' : `error:${e?.code ?? e?.message}`;
    }
    // ...and the claim must already be COMMITTED, or a concurrent worker could not
    // see it and the index would not defend anything.
    const rows = (await pg!`SELECT count(*)::int AS n FROM topup_attempts WHERE org_id = ${ORG}`) as any[];
    attemptVisibleDuringCharge = rows[0].n;
  };

  await sweepAutoTopups();
  expect(piForOrg()).toHaveLength(1);
  expect(lockDuringCharge).toBe('free');
  expect(attemptVisibleDuringCharge).toBe(1);
});

// ── the guarantees the serialization must not break ───────────────────────

dbTest('a single uncontended sweep still charges once and grants exactly the charge', async () => {
  await reseed();
  await sweepAutoTopups();
  expect(piForOrg()).toHaveLength(1);
  expect(piForOrg()[0].args.amount).toBe(5_900);       // target $60 − balance $1
  const ledger = await topupLedger();
  expect(ledger).toHaveLength(1);
  expect(Number(ledger[0].amount_micros)).toBe(5_900 * 10_000);
  const rows = await attempts();
  expect(rows).toHaveLength(1);
  expect(rows[0].state).toBe('succeeded');
});

dbTest('a balance that recovered while the worker was parked is NOT charged', async () => {
  await reseed();
  armGate();
  const workerB = sweepAutoTopups();
  await gate.reached;
  expect(gate.fired).toBe(true);
  // A purchase lands (no attempt row at all — this is the plain stale-read case).
  await pg!`UPDATE credit_accounts SET balance_micros = ${500 * M} WHERE org_id = ${ORG}`;
  releaseGate();
  await workerB;
  expect(piForOrg()).toHaveLength(0);
});
