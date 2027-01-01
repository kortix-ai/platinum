// Auto top-up — the properties that make an unattended charge safe.
//
// The two that matter most, both regressions waiting to happen:
//   TERMINATION. planTopup is top-up-to-target, so a deeply negative balance ends
//   ABOVE the threshold and the org stops being a candidate. The "add a fixed
//   amount" design cannot do that: at balance −$100 / threshold $500 / amount $501
//   it lands on $401 and re-fires every window forever.
//
//   ONE CHARGE PER SHORTFALL. The claim INSERT relies on the partial unique index
//   topup_attempts_one_inflight_idx; a 23505 means another attempt is mid-charge
//   and this cycle must skip. Here we assert the handling; autoTopup.int.test.ts
//   drives the REAL index against Postgres.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/autoTopup.test.ts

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
  cfgNum: { ...CFG_NUM },
  queries: [] as { sql: string; params: any[] }[],
  // route DB reads by a substring of the rendered SQL
  handlers: [] as { match: string; rows: any[] | ((q: any) => any[]) }[],
  insertThrows: null as any,
  account: null as any,
  card: null as any,
  adjustCalls: [] as any[],
  suspendCalls: [] as any[],
  clearSuspendCalls: [] as string[],
  markGoneCalls: [] as string[],
  piCreate: [] as any[],
  piCreateImpl: null as null | ((args: any, opts: any) => Promise<any>),
  piRetrieve: null as null | ((id: string) => Promise<any>),
  piList: null as null | ((args: any) => Promise<any>),
  audits: [] as any[],
};

// SNAPSHOT before mocking: reading `realConfig.cfgBool` from inside the factory
// would resolve to the MOCK (mock.module rebinds the live namespace), so the
// delegation would recurse into itself forever — a CPU spin, not an error.
const cfg = { ...(await import('./config')) };
mock.module('./config', () => ({
  ...cfg,
  cfgBool: (k: string) => (k === 'flags.auto_topup' ? state.flagOn : cfg.cfgBool(k)),
  cfgNumber: (k: string) => (k in state.cfgNum ? state.cfgNum[k] : cfg.cfgNumber(k)),
}));

/** The claim's locked re-read, shaped like the SELECT ... FOR UPDATE. Defaults to
 *  whatever state.account says, so a fixture that changes the account under the
 *  sweep is honoured under the lock too without every test restating it. */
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
    if (/INSERT INTO topup_attempts/.test(r.sql) && state.insertThrows) throw state.insertThrows;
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
      // BEGIN/COMMIT are recorded as pseudo-queries so a test can assert that the
      // lock + re-read + claim are one transaction and that it COMMITTED before
      // the Stripe call.
      transaction: async (fn: any) => {
        state.queries.push({ sql: '-- BEGIN', params: [] });
        try {
          const out = await fn({ execute });
          state.queries.push({ sql: '-- COMMIT', params: [] });
          return out;
        } catch (e) {
          state.queries.push({ sql: '-- ROLLBACK', params: [] });
          throw e;
        }
      },
    },
  };
});

mock.module('./credits', () => ({
  applyCreditAdjustment: async (a: any) => {
    state.adjustCalls.push(a);
    return { applied: true, balanceMicros: 0, ledgerId: 'cl_1' };
  },
  getAccount: async (orgId: string) => state.account ?? { orgId, balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null, autoTopupAmountMicros: null, autoTopupPaymentMethodId: null, autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null },
  suspendAutoTopup: async (orgId: string, reason: string) => { state.suspendCalls.push([orgId, reason]); },
  clearAutoTopupSuspension: async (orgId: string) => { state.clearSuspendCalls.push(orgId); return true; },
  isAutoTopupHold: (r: any) => typeof r === 'string' && (r.startsWith('admin:') || r.startsWith('dispute:')),
}));

// autoTopup now fires the tier evaluator after a successful settle; stub it so this
// unit test of the charge logic doesn't load the real engine (which would import
// addCredits from the mocked ./credits above and fail to resolve).
mock.module('./tierUpgrade', () => ({
  maybeEvaluateOrg: async () => {},
}));

mock.module('./paymentMethods', () => ({
  getPaymentMethodById: async (id: string) => (state.card?.id === id ? state.card : null),
  markPaymentMethodGone: async (id: string) => { state.markGoneCalls.push(id); },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
}));

mock.module('./stripe', () => ({
  getStripe: () => ({
    paymentIntents: {
      create: async (args: any, opts: any) => {
        state.piCreate.push({ args, opts });
        if (state.piCreateImpl) return state.piCreateImpl(args, opts);
        return { id: 'pi_new', status: 'succeeded' };
      },
      retrieve: async (id: string) => (state.piRetrieve ? state.piRetrieve(id) : { id, status: 'succeeded' }),
      list: async (args: any) => (state.piList ? state.piList(args) : { data: [] }),
    },
  }),
}));

const {
  planTopup, sweepAutoTopups, recoverAutoTopup, reconcileTopupSucceeded,
  reconcileTopupFailed, topupBoundsUsd, lastAttempt,
} = await import('./autoTopup');

const CFG = {
  minMicros: 5_000_000, maxMicros: 2_000_000_000,
  dailyCapCents: 50_000, maxAttempts: 6, cooldownMin: 15,
};

const M = 1_000_000;

const CARD = {
  id: 'pm_row1', orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
  brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, isDefault: true,
  detachedAt: null, createdAt: new Date(),
};

const ACCOUNT = (over: any = {}) => ({
  orgId: 'org_a', balanceMicros: 1 * M, autoTopupEnabled: true,
  autoTopupThresholdMicros: 10 * M, autoTopupAmountMicros: 50 * M,
  autoTopupPaymentMethodId: 'pm_row1', autoTopupSuspendedAt: null,
  autoTopupSuspendedReason: null, negativeSince: null, ...over,
});

// One candidate row shaped like the SELECT in findCandidates().
const candidateRows = (over: any = {}) => [{
  org_id: 'org_a', balance_micros: 1 * M, threshold: 10 * M, amount: 50 * M, pm_id: 'pm_row1', ...over,
}];

function setupHappyPath(over: { candidate?: any; guards?: any; account?: any } = {}) {
  state.handlers = [
    { match: 'FROM credit_accounts ca', rows: candidateRows(over.candidate) },
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [] },       // reaper
    { match: 'charged_cents_24h', rows: [{ last_min_ago: null, attempts_24h: 0, charged_cents_24h: 0, ...(over.guards ?? {}) }] },
  ];
  state.account = ACCOUNT(over.account);
  state.card = CARD;
}

beforeEach(() => {
  state.flagOn = true;
  state.cfgNum = { ...CFG_NUM };
  state.queries = [];
  state.handlers = [];
  state.insertThrows = null;
  state.account = null;
  state.card = null;
  state.adjustCalls = [];
  state.suspendCalls = [];
  state.clearSuspendCalls = [];
  state.markGoneCalls = [];
  state.piCreate = [];
  state.piCreateImpl = null;
  state.piRetrieve = null;
  state.piList = null;
  state.audits = [];
});

// ── planTopup: TERMINATION ────────────────────────────────────────────────

test('top-up-to-target from a DEEPLY NEGATIVE balance lands ABOVE the threshold — it cannot re-fire', () => {
  // The exact scenario the fixed-amount design loops on forever.
  const balance = -100 * M, threshold = 500 * M, amount = 501 * M;
  const cfg = { ...CFG, maxMicros: 2_000_000 * M };
  const p = planTopup({ balanceMicros: balance, thresholdMicros: threshold, amountMicros: amount }, cfg)!;
  expect(p).not.toBeNull();
  const after = balance + p.creditMicros;
  expect(after).toBeGreaterThanOrEqual(threshold);       // no longer a candidate
  expect(p.clampedBelowThreshold).toBe(false);
  // And the proof it terminates: re-planning at the new balance returns null.
  expect(planTopup({ balanceMicros: after, thresholdMicros: threshold, amountMicros: amount }, cfg)).toBeNull();
});

test('the naive "add a fixed amount" design would NOT have terminated (documents the bug avoided)', () => {
  const threshold = 500 * M, amount = 501 * M;
  let balance = -100 * M;
  balance += amount;                                    // what add-a-fixed-amount would do
  expect(balance).toBeLessThan(threshold);              // $401 — still below → re-fires
});

test('charge and credit reconcile EXACTLY: creditMicros is always chargeCents × 10 000', () => {
  for (const [bal, thr, amt] of [[0, 10, 50], [-7.77, 12.5, 33.33], [9.999, 10, 5], [-1000, 500, 501]]) {
    const p = planTopup({ balanceMicros: bal * M, thresholdMicros: thr * M, amountMicros: amt * M },
      { ...CFG, maxMicros: 2_000_000 * M })!;
    expect(p.creditMicros).toBe(p.chargeCents * 10_000);
    // Never grant more than the customer was charged.
    expect(p.creditMicros).toBeLessThanOrEqual(p.chargeCents * 10_000);
  }
});

test('planTopup returns null when the balance is at or above the threshold', () => {
  expect(planTopup({ balanceMicros: 10 * M, thresholdMicros: 10 * M, amountMicros: 50 * M }, CFG)).toBeNull();
  expect(planTopup({ balanceMicros: 99 * M, thresholdMicros: 10 * M, amountMicros: 50 * M }, CFG)).toBeNull();
});

test('planTopup refuses non-finite or non-positive settings', () => {
  expect(planTopup({ balanceMicros: NaN, thresholdMicros: 10 * M, amountMicros: 50 * M }, CFG)).toBeNull();
  expect(planTopup({ balanceMicros: 0, thresholdMicros: 0, amountMicros: 50 * M }, CFG)).toBeNull();
  expect(planTopup({ balanceMicros: 0, thresholdMicros: 10 * M, amountMicros: 0 }, CFG)).toBeNull();
  expect(planTopup({ balanceMicros: 0, thresholdMicros: 10 * M, amountMicros: -5 * M }, CFG)).toBeNull();
  expect(planTopup({ balanceMicros: 0, thresholdMicros: Infinity, amountMicros: 50 * M }, CFG)).toBeNull();
});

test('a tiny shortfall is clamped UP to the configured minimum and overshoots (still terminates)', () => {
  // want = (10 + 1) − 9.99 = $1.01, below the $5 configured minimum.
  const p = planTopup({ balanceMicros: 9.99 * M, thresholdMicros: 10 * M, amountMicros: 1 * M }, CFG)!;
  expect(p.clamped).toBe('min');
  expect(p.creditMicros).toBe(5_000_000);
  expect(p.clampedBelowThreshold).toBe(false);
  expect(9.99 * M + p.creditMicros).toBeGreaterThanOrEqual(10 * M);
});

test('a shortfall past the configured maximum is clamped DOWN and flagged, not looped', () => {
  const p = planTopup({ balanceMicros: -5000 * M, thresholdMicros: 100 * M, amountMicros: 100 * M }, CFG)!;
  expect(p.clamped).toBe('max');
  expect(p.creditMicros).toBe(CFG.maxMicros);
  expect(p.clampedBelowThreshold).toBe(true);           // the caller logs this and waits for cooldown
});

test('topupBoundsUsd surfaces the config the API validates against', () => {
  // min_gap_usd is how far the TARGET must sit above the threshold: the customer
  // sets an absolute "bring my balance to $Y", and the stored amount is the
  // derived delta. Falls back to 10 when the key is unset, as here.
  expect(topupBoundsUsd()).toEqual({ min_usd: 5, max_usd: 2000, min_gap_usd: 10 });
  state.cfgNum['billing.auto_topup_max_amount_usd'] = 1;   // max below min
  expect(topupBoundsUsd().max_usd).toBe(5);               // coerced to >= min, never inverted
});

// ── the kill switch ───────────────────────────────────────────────────────

test('flags.auto_topup OFF → cheap return, ZERO queries', async () => {
  state.flagOn = false;
  setupHappyPath();
  await sweepAutoTopups();
  expect(state.queries).toHaveLength(0);
  expect(state.piCreate).toHaveLength(0);
});

// ── candidate selection ───────────────────────────────────────────────────

test('the candidate query excludes suspended, card-less, internal and tombstoned orgs', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  const q = state.queries.find((x: any) => x.sql.includes('FROM credit_accounts ca'))!;
  expect(q.sql).toContain('ca.auto_topup_enabled');
  expect(q.sql).toContain('ca.auto_topup_suspended_at IS NULL');
  expect(q.sql).toContain('ca.auto_topup_payment_method_id IS NOT NULL');
  expect(q.sql).toContain('ca.balance_micros < ca.auto_topup_threshold_micros');
  expect(q.sql).toContain("metadata->>'internal'");
  expect(q.sql).toContain('org_tombstones');
});

// ── the happy path ────────────────────────────────────────────────────────

test('a candidate is charged once and granted exactly what was charged', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  const { args, opts } = state.piCreate[0];
  // balance $1, threshold $10, amount $50 → target $60 → charge $59
  expect(args.amount).toBe(5900);
  expect(args.currency).toBe('usd');
  expect(args.off_session).toBe(true);
  expect(args.confirm).toBe(true);
  expect(args.customer).toBe('cus_1');
  expect(args.payment_method).toBe('pm_stripe1');
  expect(args.metadata.org_id).toBe('org_a');
  expect(args.metadata.topup_attempt_id).toMatch(/^tua_/);
  // PER-ATTEMPT Stripe idempotency key, derived from the attempt id.
  expect(opts.idempotencyKey).toBe(`topup_${args.metadata.topup_attempt_id}`);

  expect(state.adjustCalls).toHaveLength(1);
  const a = state.adjustCalls[0];
  expect(a.type).toBe('topup');
  expect(a.amountMicros).toBe(5900 * 10_000);            // == charge, to the µ$
  expect(a.idempotencyKey).toBe(`topup:${args.metadata.topup_attempt_id}`);
  expect(a.externalRef).toBe('pi_new');
});

test('the attempt row is claimed pending, moved to processing BEFORE the Stripe call, then succeeded', async () => {
  setupHappyPath();
  const order: string[] = [];
  state.piCreateImpl = async () => {
    // Snapshot what the DB has seen at the moment Stripe is called.
    order.push(...state.queries.map((q: any) => q.sql));
    return { id: 'pi_new', status: 'succeeded' };
  };
  await sweepAutoTopups();
  const beforeStripe = order.join('\n');
  expect(beforeStripe).toContain('INSERT INTO topup_attempts');
  expect(beforeStripe).toContain("SET state = 'processing'");
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("SET state = 'succeeded'");
});

// ── the one-in-flight guarantee ───────────────────────────────────────────

test('a unique violation on the claim (23505) SKIPS the org — no second PaymentIntent', async () => {
  setupHappyPath();
  const e: any = new Error('duplicate key value violates unique constraint "topup_attempts_one_inflight_idx"');
  e.code = '23505';
  state.insertThrows = e;
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);                // the decisive assertion
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.suspendCalls).toHaveLength(0);            // not a failure, just a skip
});

test('a NON-unique DB error on the claim does not silently swallow (no charge, logged)', async () => {
  setupHappyPath();
  const e: any = new Error('connection terminated');
  e.code = '08006';
  state.insertThrows = e;
  await sweepAutoTopups();                               // must not throw out of the loop
  expect(state.piCreate).toHaveLength(0);
});

// The claim used to be: read eligibility, then INSERT. The partial index only
// forbids two SIMULTANEOUS in-flight attempts, so a worker that read a
// below-threshold balance, waited while another worker charged, granted and
// SETTLED (vacating the index slot), then inserted its own claim charged the
// customer a second time for the same shortfall — and, with an equally stale
// charged-in-24h, spent the daily cap twice. Deciding and claiming now happen in
// one transaction under the account row lock. autoTopup.race.int.test.ts drives
// that interleaving against a real Postgres.

test('the claim is ONE transaction: lock the account row, re-read, THEN insert', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  const sqls = state.queries.map((q: any) => q.sql);
  const at = (pred: (s: string) => boolean) => sqls.findIndex(pred);

  const begin = at((s) => s === '-- BEGIN');
  const lock = at((s) => /FOR UPDATE/.test(s) && /credit_accounts/.test(s));
  const guards = sqls.findIndex((s: string, i: number) => i > lock && s.includes('charged_cents_24h'));
  const claim = at((s) => s.includes('INSERT INTO topup_attempts'));
  const commit = at((s) => s === '-- COMMIT');

  expect(begin).toBeGreaterThanOrEqual(0);
  expect(lock).toBeGreaterThan(begin);        // the lock is the first thing in the tx
  expect(guards).toBeGreaterThan(lock);       // cooldown + 24h counters re-read UNDER it
  expect(claim).toBeGreaterThan(guards);      // and only then is the slot claimed
  expect(commit).toBeGreaterThan(claim);
});

test('the account row lock is NOT held across the Stripe call', async () => {
  setupHappyPath();
  let sqlsAtCharge: string[] = [];
  state.piCreateImpl = async () => {
    sqlsAtCharge = state.queries.map((q: any) => q.sql);
    return { id: 'pi_new', status: 'succeeded' };
  };
  await sweepAutoTopups();
  // A Stripe timeout must never stall every other billing write for the org.
  const markers = sqlsAtCharge.filter((s) => s === '-- BEGIN' || s === '-- COMMIT' || s === '-- ROLLBACK');
  expect(markers.at(-1)).toBe('-- COMMIT');
});

test('NO leader lock / advisory lock is taken — a split-brained leader is the bug, not the fix', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  const all = state.queries.map((q: any) => q.sql.toLowerCase()).join('\n');
  expect(all).not.toContain('pg_advisory');
});

test('the plan is computed from the LOCKED read, not the pre-check read', async () => {
  setupHappyPath();
  // The pre-check sees $1 (chargeable). The locked read sees a balance that
  // recovered in between — which is what a stale worker's claim must observe.
  state.handlers.unshift({
    match: 'FOR UPDATE',
    rows: () => [{
      balance_micros: 500 * M, auto_topup_enabled: true, threshold: 10 * M,
      amount: 50 * M, pm_id: 'pm_row1', suspended_at: null,
    }],
  });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO topup_attempts'))).toBe(false);
});

test('a suspension applied under the CLAIM LOCK stops the charge', async () => {
  setupHappyPath();
  state.handlers.unshift({
    match: 'FOR UPDATE',
    rows: () => [{
      balance_micros: 1 * M, auto_topup_enabled: true, threshold: 10 * M,
      amount: 50 * M, pm_id: 'pm_row1', suspended_at: new Date(),
    }],
  });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

test('the daily cap is recomputed under the lock: a charge that landed meanwhile is counted', async () => {
  setupHappyPath();
  // Pre-check: nothing charged today. Under the lock: $490 of the $500 cap is gone.
  let seen = 0;
  state.handlers.unshift({
    match: 'charged_cents_24h',
    rows: () => [{ last_min_ago: null, attempts_24h: 0, charged_cents_24h: seen++ === 0 ? 0 : 49_000 }],
  });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(state.piCreate[0].args.amount).toBe(1_000);      // clamped to the REAL headroom
});

// ── guards ────────────────────────────────────────────────────────────────

test('cooldown: an attempt inside the window skips before the card is even read', async () => {
  setupHappyPath({ guards: { last_min_ago: 3 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO topup_attempts'))).toBe(false);
});

test('cooldown counts attempts of ANY outcome (a failure still holds the window)', async () => {
  setupHappyPath({ guards: { last_min_ago: 14.9 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  setupHappyPath({ guards: { last_min_ago: 15.1 } });
  state.queries = [];
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
});

test('attempt cap: at max attempts in 24h the org is skipped (but NOT suspended)', async () => {
  setupHappyPath({ guards: { attempts_24h: 6 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(state.suspendCalls).toHaveLength(0);
});

test('daily money cap EXHAUSTED (no room for a minimum top-up) → PAUSE, never suspend', async () => {
  // $499.60 of a $500 cap: 40¢ left, below both Stripe's 50¢ floor and the $5
  // configured minimum, so there is nothing useful left to charge. The cap bounds
  // money per rolling day; it resumes on its own, so nothing is suspended.
  setupHappyPath({ guards: { charged_cents_24h: 49_960 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(state.suspendCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.topup_daily_cap');
});

test('daily money cap PARTIALLY used → the charge is CLAMPED to the headroom, never past the cap', async () => {
  // $490 used of $500. The shortfall wants $59, only $10 of headroom remains.
  setupHappyPath({ guards: { charged_cents_24h: 49_000 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(state.piCreate[0].args.amount).toBe(1_000);              // exactly the headroom
  expect(state.suspendCalls).toHaveLength(0);
  // Charge and credit still reconcile to the µ$.
  expect(state.adjustCalls[0].amountMicros).toBe(1_000 * 10_000);
});

test('the cap is an ABSOLUTE bound: charged24h + charge never exceeds it', async () => {
  for (const used of [0, 10_000, 25_000, 45_000, 49_000, 49_500]) {
    setupHappyPath({ guards: { charged_cents_24h: used } });
    state.piCreate = [];
    await sweepAutoTopups();
    const charged = state.piCreate[0]?.args.amount ?? 0;
    expect(used + charged).toBeLessThanOrEqual(50_000);
  }
});

test('a single top-up LARGER than the whole daily cap is clamped, not bricked', async () => {
  // The shipped defaults allow amount up to $2000 against a $500 daily cap. Under
  // a literal "exceeding the cap suspends" rule such an org could NEVER top up.
  setupHappyPath({
    candidate: { balance_micros: 0, threshold: 500 * M, amount: 501 * M },
    account: { balanceMicros: 0, autoTopupThresholdMicros: 500 * M, autoTopupAmountMicros: 501 * M },
  });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(state.piCreate[0].args.amount).toBe(50_000);             // the $500 cap
  expect(state.suspendCalls).toHaveLength(0);
});

test('daily cap of 0 means UNCAPPED (per the config contract)', async () => {
  state.cfgNum['billing.auto_topup_daily_cap_usd'] = 0;
  setupHappyPath({ guards: { charged_cents_24h: 9_999_999 } });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(state.suspendCalls).toHaveLength(0);
});

test('the money cap sums only SUCCEEDED attempts', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  const q = state.queries.find((x: any) => x.sql.includes('charged_cents_24h'))!;
  expect(q.sql).toContain("state = 'succeeded'");
});

// ── card preconditions ────────────────────────────────────────────────────

test('a missing card row suspends and never opens an attempt', async () => {
  setupHappyPath();
  state.card = null;
  await sweepAutoTopups();
  expect(state.suspendCalls).toEqual([['org_a', 'saved card missing']]);
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO topup_attempts'))).toBe(false);
});

test('a DETACHED card suspends — a removed card is never charged', async () => {
  setupHappyPath();
  state.card = { ...CARD, detachedAt: new Date() };
  await sweepAutoTopups();
  expect(state.suspendCalls).toEqual([['org_a', 'saved card removed']]);
  expect(state.piCreate).toHaveLength(0);
});

test("a card belonging to ANOTHER org is refused (no cross-tenant charge)", async () => {
  setupHappyPath();
  state.card = { ...CARD, orgId: 'org_other' };
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
  expect(state.suspendCalls).toEqual([['org_a', 'saved card missing']]);
});

// ── re-read before charging ───────────────────────────────────────────────

test('a balance that recovered between the candidate query and the charge is NOT charged', async () => {
  setupHappyPath();
  state.account = ACCOUNT({ balanceMicros: 500 * M });   // a purchase landed meanwhile
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

test('settings switched off under the sweep → no charge', async () => {
  setupHappyPath();
  state.account = ACCOUNT({ autoTopupEnabled: false });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

test('a suspension applied under the sweep → no charge', async () => {
  setupHappyPath();
  state.account = ACCOUNT({ autoTopupSuspendedAt: new Date() });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

test('the card pointer changed under the sweep → no charge on the stale card', async () => {
  setupHappyPath();
  state.account = ACCOUNT({ autoTopupPaymentMethodId: 'pm_other' });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

test('a charge under Stripe\'s 50¢ floor is skipped rather than sent to be rejected', async () => {
  state.cfgNum['billing.auto_topup_min_amount_usd'] = 0.001;
  setupHappyPath({ candidate: { balance_micros: 9_999_000, threshold: 10 * M, amount: 1_000 } });
  state.account = ACCOUNT({ balanceMicros: 9_999_000, autoTopupThresholdMicros: 10 * M, autoTopupAmountMicros: 1_000 });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);
});

// ── outcome classification ────────────────────────────────────────────────

test('authentication_required (SCA) → requires_action + SUSPEND (a sweep can never satisfy SCA)', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => {
    const e: any = new Error('This PaymentIntent requires authentication');
    e.type = 'StripeCardError';
    e.code = 'authentication_required';
    e.payment_intent = { id: 'pi_sca' };
    throw e;
  };
  await sweepAutoTopups();
  expect(state.suspendCalls).toEqual([['org_a', 'authentication required']]);
  expect(state.adjustCalls).toHaveLength(0);
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("state = 'requires_action'");
  expect(state.audits.map((a: any) => a.action)).toContain('billing.topup_requires_action');
});

test('a returned requires_action status (not thrown) is handled the same way', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => ({ id: 'pi_ra', status: 'requires_action' });
  await sweepAutoTopups();
  expect(state.suspendCalls).toEqual([['org_a', 'authentication required']]);
  expect(state.adjustCalls).toHaveLength(0);
});

test('hard declines → failed + SUSPEND', async () => {
  for (const code of ['card_declined', 'expired_card', 'insufficient_funds']) {
    setupHappyPath();
    state.suspendCalls = [];
    state.piCreateImpl = async () => {
      const e: any = new Error(`declined: ${code}`);
      e.type = 'StripeCardError';
      e.code = 'card_declined';
      e.decline_code = code;
      throw e;
    };
    await sweepAutoTopups();
    expect(state.suspendCalls).toHaveLength(1);
    expect(state.suspendCalls[0][1]).toContain('card declined');
    expect(state.adjustCalls).toHaveLength(0);
  }
});

test('a TRANSIENT network error → failed WITHOUT suspending, so the next window retries', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => {
    const e: any = new Error('An error occurred with our connection to Stripe');
    e.type = 'StripeConnectionError';
    throw e;
  };
  await sweepAutoTopups();
  expect(state.suspendCalls).toHaveLength(0);             // still must not suspend
  const all = state.queries.map((q: any) => q.sql).join('\n');
  // NOT 'failed'. A connection error means we never learned whether the
  // PaymentIntent succeeded. Marking it failed released the one-in-flight slot AND
  // hid the row from reapStaleAttempts (which scans pending/processing only), so
  // the next sweep charged the same shortfall again under a fresh Stripe
  // idempotency key that Stripe cannot collapse. The slot stays claimed instead.
  expect(all).toContain("SET state = 'processing'");
  expect(all).not.toContain("SET state = 'failed'");
});

test('a transient DECLINE (processing_error) does NOT suspend either', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => {
    const e: any = new Error('processing error');
    e.type = 'StripeCardError';
    e.code = 'card_declined';
    e.decline_code = 'processing_error';
    throw e;
  };
  await sweepAutoTopups();
  expect(state.suspendCalls).toHaveLength(0);
});

test('resource_missing (card gone at Stripe) marks the card gone AND suspends', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => {
    const e: any = new Error('No such PaymentMethod');
    e.type = 'StripeInvalidRequestError';
    e.code = 'resource_missing';
    throw e;
  };
  await sweepAutoTopups();
  expect(state.markGoneCalls).toEqual(['pm_row1']);
  expect(state.suspendCalls).toEqual([['org_a', 'saved card unavailable']]);
});

test('an invalid-request error suspends rather than burning 6 attempts a day on our own bug', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => {
    const e: any = new Error('Amount must be at least 50 cents');
    e.type = 'StripeInvalidRequestError';
    e.code = 'amount_too_small';
    throw e;
  };
  await sweepAutoTopups();
  expect(state.suspendCalls).toHaveLength(1);
  expect(state.suspendCalls[0][1]).toContain('payment could not be set up');
});

// ── never throws ──────────────────────────────────────────────────────────

test('sweepAutoTopups NEVER throws — it runs inside the billing loop', async () => {
  setupHappyPath();
  state.piCreateImpl = async () => { throw new Error('boom'); };
  await sweepAutoTopups();                               // no rejection
  state.handlers = [{ match: 'FROM credit_accounts ca', rows: () => { throw new Error('DB down'); } }];
  await sweepAutoTopups();                               // no rejection
  expect(true).toBe(true);
});

test('one bad org does not stop the others', async () => {
  state.handlers = [
    { match: 'FROM credit_accounts ca', rows: [
      { org_id: 'org_bad', balance_micros: 1 * M, threshold: 10 * M, amount: 50 * M, pm_id: 'pm_missing' },
      { org_id: 'org_a', balance_micros: 1 * M, threshold: 10 * M, amount: 50 * M, pm_id: 'pm_row1' },
    ] },
    { match: 'charged_cents_24h', rows: [{ last_min_ago: null, attempts_24h: 0, charged_cents_24h: 0 }] },
  ];
  state.card = CARD;
  state.account = ACCOUNT();
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);                // org_a still charged
});

// ── webhook reconciliation ────────────────────────────────────────────────

test('reconcileTopupSucceeded grants from the ATTEMPT row, not the event amounts', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [{
    id: 'tua_1', org_id: 'org_a', state: 'processing', charge_cents: 5900,
    credit_micros: 59_000_000, stripe_payment_intent_id: 'pi_1', granted_at: null,
  }] }];
  await reconcileTopupSucceeded({ id: 'pi_1', amount: 999_999, metadata: { topup_attempt_id: 'tua_1' } }, 'evt_1');
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].amountMicros).toBe(59_000_000);   // the ROW, not amount 999999
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_1');
});

test('a PaymentIntent that belongs to no attempt is ignored by both reconcilers', async () => {
  // No metadata AND no attempt row naming this PI. The lookup by PI id is the
  // fallback that settles invoice-charged top-ups (Stripe does not copy invoice
  // metadata onto the PaymentIntent it creates), so a miss here must still grant
  // nothing — a purchase's PaymentIntent takes exactly this path.
  state.handlers = [{ match: 'FROM topup_attempts WHERE stripe_payment_intent_id', rows: [] }];
  await reconcileTopupSucceeded({ id: 'pi_x', metadata: {} }, 'evt_1');
  await reconcileTopupFailed({ id: 'pi_x', metadata: {} }, 'evt_1');
  expect(state.adjustCalls).toHaveLength(0);
  // One lookup per reconciler, and nothing else: no state was written.
  expect(state.queries.every((q: any) => /SELECT id FROM topup_attempts/.test(q.sql))).toBe(true);
});

test('an unknown attempt id audits instead of granting', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [] }];
  await reconcileTopupSucceeded({ id: 'pi_1', metadata: { topup_attempt_id: 'tua_ghost', org_id: 'org_a' } }, 'evt_1');
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.topup_unknown_attempt');
});

test('a webhook grant after the sweep already granted is a ledger no-op (same key)', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [{
    id: 'tua_1', org_id: 'org_a', state: 'succeeded', charge_cents: 5900,
    credit_micros: 59_000_000, stripe_payment_intent_id: 'pi_1', granted_at: new Date(),
  }] }];
  await reconcileTopupSucceeded({ id: 'pi_1', metadata: { topup_attempt_id: 'tua_1' } }, 'evt_2');
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_1');   // dedups in credits.ts
});

test('payment_failed does NOT un-grant an already-succeeded attempt (Stripe re-ordering)', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [{
    id: 'tua_1', org_id: 'org_a', state: 'succeeded', charge_cents: 5900,
    credit_micros: 59_000_000, stripe_payment_intent_id: 'pi_1', granted_at: new Date(),
  }] }];
  await reconcileTopupFailed({ id: 'pi_1', metadata: { topup_attempt_id: 'tua_1' }, last_payment_error: { code: 'card_declined' } }, 'evt_3');
  expect(state.suspendCalls).toHaveLength(0);
  expect(state.queries.some((q: any) => q.sql.includes("state = 'failed'"))).toBe(false);
});

test('payment_failed with authentication_required routes to requires_action + suspend', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE id', rows: [{
    id: 'tua_1', org_id: 'org_a', state: 'processing', charge_cents: 5900,
    credit_micros: 59_000_000, stripe_payment_intent_id: 'pi_1', granted_at: null,
  }] }];
  await reconcileTopupFailed({ id: 'pi_1', metadata: { topup_attempt_id: 'tua_1' }, last_payment_error: { code: 'authentication_required' } }, 'evt_4');
  expect(state.suspendCalls).toEqual([['org_a', 'authentication required']]);
});

// ── recovery ──────────────────────────────────────────────────────────────

test('recoverAutoTopup clears the suspension AND releases the stuck attempt holding the slot', async () => {
  state.handlers = [
    { match: 'SELECT id, state, stripe_payment_intent_id', rows: [{
      id: 'tua_stuck', state: 'requires_action', stripe_payment_intent_id: null,
      charge_mode: 'payment_intent', charge_cents: 5900, credit_micros: 59_000_000,
    }] },
    { match: 'UPDATE topup_attempts', rows: [{ id: 'tua_stuck', prev_state: 'requires_action' }] },
  ];
  const r = await recoverAutoTopup('org_a');
  expect(r.cleared).toBe(true);
  expect(r.canceled).toBe(1);
  expect(state.clearSuspendCalls).toEqual(['org_a']);
  const sel = state.queries.find((x: any) => x.sql.includes('SELECT id, state, stripe_payment_intent_id'))!;
  expect(sel.sql).toContain('granted_at IS NULL');        // never cancel a granted attempt
  const q = state.queries.find((x: any) => x.sql.includes('UPDATE topup_attempts'))!;
  expect(q.sql).toContain("state = 'canceled'");
  expect(q.sql).toContain('granted_at IS NULL');
});

test('lastAttempt surfaces the real failure text for the UI', async () => {
  state.handlers = [{ match: 'FROM topup_attempts WHERE org_id', rows: [{
    id: 'tua_1', state: 'failed', charge_cents: 5900, failure_code: 'expired_card',
    failure_message: 'Your card has expired.', created_at: new Date(),
  }] }];
  const a = await lastAttempt('org_a');
  expect(a!.failure_code).toBe('expired_card');
  expect(a!.state).toBe('failed');
});

// ── stale-attempt reaper ──────────────────────────────────────────────────

test('a stale attempt WITH a PaymentIntent is resolved from Stripe and granted', async () => {
  state.handlers = [
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [{
      id: 'tua_stale', org_id: 'org_a', state: 'processing', charge_cents: 5900,
      credit_micros: 59_000_000, stripe_payment_intent_id: 'pi_stale', payment_method_id: 'pm_row1',
    }] },
    { match: 'AND updated_at < now()', rows: [{ ok: 1 }] },
    { match: 'FROM credit_accounts ca', rows: [] },
  ];
  state.piRetrieve = async (id: string) => ({ id, status: 'succeeded' });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_stale');
});

test('a stale attempt with NO PaymentIntent is only freed after Stripe confirms no charge exists', async () => {
  state.handlers = [
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [{
      id: 'tua_orphan', org_id: 'org_a', state: 'pending', charge_cents: 5900,
      credit_micros: 59_000_000, stripe_payment_intent_id: null, payment_method_id: 'pm_row1',
    }] },
    { match: 'FROM credit_accounts ca', rows: [] },
  ];
  state.card = CARD;
  state.piList = async () => ({ data: [] });               // no charge for this attempt
  await sweepAutoTopups();
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("failure_code = 'abandoned'");     // slot freed, no charge existed
  expect(state.adjustCalls).toHaveLength(0);
});

test('a stale attempt whose charge DID happen is granted, not abandoned (no double charge later)', async () => {
  state.handlers = [
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [{
      id: 'tua_orphan2', org_id: 'org_a', state: 'pending', charge_cents: 5900,
      credit_micros: 59_000_000, stripe_payment_intent_id: null, payment_method_id: 'pm_row1',
    }] },
    { match: 'FROM credit_accounts ca', rows: [] },
  ];
  state.card = CARD;
  state.piList = async () => ({ data: [{ id: 'pi_found', status: 'succeeded', metadata: { topup_attempt_id: 'tua_orphan2' } }] });
  await sweepAutoTopups();
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].externalRef).toBe('pi_found');
});

test('if Stripe cannot be reached, a stale no-PI attempt KEEPS its slot (never freed on a guess)', async () => {
  state.handlers = [
    { match: 'FROM topup_attempts\n     WHERE state IN', rows: [{
      id: 'tua_unknown', org_id: 'org_a', state: 'processing', charge_cents: 5900,
      credit_micros: 59_000_000, stripe_payment_intent_id: null, payment_method_id: 'pm_row1',
    }] },
    { match: 'FROM credit_accounts ca', rows: [] },
  ];
  state.card = CARD;
  state.piList = async () => { throw new Error('Stripe unreachable'); };
  await sweepAutoTopups();
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain("state = 'failed'");
  expect(state.adjustCalls).toHaveLength(0);
});

// ── unknown outcome: REPLAY the original request, don't go looking for it ──
//
// An attempt with no PaymentIntent id is the CP dying between the claim and the
// answer. Listing the customer's recent PaymentIntents and matching metadata
// cannot settle it: on a busy customer the real intent is off the page, the reaper
// reads that as "no charge was ever made", frees the in-flight slot, and the next
// sweep charges the same shortfall a second time. The attempt still carries the
// idempotency key its creation was sent with, and Stripe replays the stored
// response for a key it has seen — the original PaymentIntent, or the original
// error. That is an answer, not a guess.

/** A stale attempt that never recorded a PaymentIntent id. */
const STALE_NO_PI = (over: any = {}) => ({
  id: 'tua_unk', org_id: 'org_a', state: 'processing', charge_cents: 5900,
  credit_micros: 59_000_000, stripe_payment_intent_id: null, payment_method_id: 'pm_row1',
  stripe_idempotency_key: 'topup_tua_unk', age_min: 45, ...over,
});
const reaperOnly = (row: any, stillAuthorized = true) => [
  { match: 'FROM topup_attempts\n     WHERE state IN', rows: [row] },
  // The reaper's "may this account still be charged?" check, ahead of any replay.
  { match: 'JOIN billing_payment_methods pm ON pm.id = ca.auto_topup_payment_method_id', rows: stillAuthorized ? [{ ok: 1 }] : [] },
  { match: 'FROM credit_accounts ca', rows: [] },      // no candidates: reaper only
];
/** 100 unrelated PaymentIntents — i.e. the attempt's own intent is NOT on page one. */
const busyPage = (n = 100) =>
  Array.from({ length: n }, (_, i) => ({ id: `pi_other_${i}`, status: 'succeeded', metadata: {} }));

test('an unknown outcome is settled by REPLAYING the stored idempotency key, not by listing', async () => {
  state.handlers = reaperOnly(STALE_NO_PI());
  state.card = CARD;
  let listed = 0;
  state.piList = async () => { listed++; return { data: busyPage(), has_more: true }; };
  // Stripe returns the ORIGINAL PaymentIntent for a key it has already seen.
  state.piCreateImpl = async (_args: any, opts: any) => (
    opts?.idempotencyKey === 'topup_tua_unk'
      ? { id: 'pi_original', status: 'succeeded' }
      : { id: 'pi_SECOND_CHARGE', status: 'succeeded' }
  );

  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);                        // ONE call, and it is the replay
  expect(state.piCreate[0].opts.idempotencyKey).toBe('topup_tua_unk');
  expect(listed).toBe(0);                                        // the page-one guess is not consulted
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].idempotencyKey).toBe('topup:tua_unk');
  expect(state.adjustCalls[0].externalRef).toBe('pi_original');   // the FIRST charge, not a second
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain("failure_code = 'abandoned'");
  expect(all).toContain('SET stripe_payment_intent_id =');        // recorded, so a re-reap retrieves
});

test('the replay body is IDENTICAL to the original create (Stripe refuses a differing replay)', async () => {
  setupHappyPath();
  await sweepAutoTopups();
  const original = state.piCreate[0];
  const attemptId = original.args.metadata.topup_attempt_id;

  // The same attempt, now reaped as an unknown outcome.
  state.piCreate = [];
  state.handlers = reaperOnly(STALE_NO_PI({
    id: attemptId, stripe_idempotency_key: `topup_${attemptId}`,
    charge_cents: original.args.amount, credit_micros: original.args.amount * 10_000,
  }));
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(1);
  expect(state.piCreate[0].args).toEqual(original.args);          // amount, customer, metadata, all of it
  expect(state.piCreate[0].opts.idempotencyKey).toBe(original.opts.idempotencyKey);
});

test('an INCONCLUSIVE replay never frees the slot and never falls back to a guess', async () => {
  for (const err of [
    { type: 'StripeIdempotencyError', code: 'idempotency_error' },
    { type: 'StripeConnectionError', code: '' },
    { type: 'StripeAPIError', code: '' },
  ]) {
    state.queries = [];
    state.piCreate = [];
    state.adjustCalls = [];
    state.handlers = reaperOnly(STALE_NO_PI());
    state.card = CARD;
    let listed = 0;
    state.piList = async () => { listed++; return { data: [], has_more: false }; };
    state.piCreateImpl = async () => { const e: any = new Error('nope'); Object.assign(e, err); throw e; };

    await sweepAutoTopups();
    const all = state.queries.map((q: any) => q.sql).join('\n');
    expect(all).not.toContain("failure_code = 'abandoned'");
    expect(all).not.toContain("state = 'failed'");
    expect(listed).toBe(0);                                       // an empty list must not settle it
    expect(state.adjustCalls).toHaveLength(0);
  }
});

test('a replay that returns the ORIGINAL decline settles definitively (no money moved)', async () => {
  state.handlers = reaperOnly(STALE_NO_PI());
  state.card = CARD;
  state.piCreateImpl = async () => {
    const e: any = new Error('Your card was declined.');
    e.type = 'StripeCardError'; e.code = 'card_declined'; e.decline_code = 'expired_card';
    throw e;
  };
  await sweepAutoTopups();
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("state = 'failed'");                      // the slot is freed, correctly
  expect(state.adjustCalls).toHaveLength(0);
  expect(state.suspendCalls[0][1]).toContain('card declined');
});

test('an attempt older than Stripe keeps idempotency keys is NEVER replayed', async () => {
  // A 30h-old key is pruned: "replaying" it would be a brand-new charge that
  // nothing can collapse. Scan instead.
  state.handlers = reaperOnly(STALE_NO_PI({ age_min: 30 * 60 }));
  state.card = CARD;
  state.piList = async () => ({ data: [], has_more: false });
  await sweepAutoTopups();
  expect(state.piCreate).toHaveLength(0);                         // the decisive assertion
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).toContain("failure_code = 'abandoned'");            // an exhausted history IS an answer
});

test('the fallback scan PAGINATES: an intent past page one is found, not written off', async () => {
  state.handlers = reaperOnly(STALE_NO_PI({ stripe_idempotency_key: null }));   // no key to replay
  state.card = CARD;
  const calls: any[] = [];
  state.piList = async (args: any) => {
    calls.push(args);
    if (calls.length < 3) return { data: busyPage(), has_more: true };
    return { data: [{ id: 'pi_page3', status: 'succeeded', metadata: { topup_attempt_id: 'tua_unk' } }], has_more: false };
  };
  await sweepAutoTopups();
  expect(calls).toHaveLength(3);
  expect(calls[1].starting_after).toBe('pi_other_99');            // real pagination, not the same page
  expect(state.adjustCalls).toHaveLength(1);
  expect(state.adjustCalls[0].externalRef).toBe('pi_page3');
});

test('a scan that runs out of pages KEEPS the slot — "not found" is not "not there"', async () => {
  state.handlers = reaperOnly(STALE_NO_PI({ stripe_idempotency_key: null }));
  state.card = CARD;
  let n = 0;
  state.piList = async () => { n++; return { data: busyPage(), has_more: true }; };
  await sweepAutoTopups();
  expect(n).toBeGreaterThan(1);                                   // it did page
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain("failure_code = 'abandoned'");
  expect(all).not.toContain("state = 'failed'");
});
