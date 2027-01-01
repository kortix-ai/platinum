// Saved cards — capture, upsert and removal.
//
// The properties worth guarding:
//   • card capture never throws. It runs AFTER the grant in the webhook, so a
//     Stripe hiccup here must not turn a webhook whose credit already landed into
//     an endless retry;
//   • no PAN / CVC ever reaches the INSERT — only brand/last4/expiry;
//   • the pm_ id is the dedup key and cannot cross tenants;
//   • removing the auto-topup card turns auto top-up OFF while PRESERVING the
//     threshold and amount, and says why. Silently re-pointing at some other card
//     would charge a card the customer never nominated.
//
// Mocking note: mock.module is process-global. Run PER FILE:
//   bun test src/paymentMethods.test.ts

import { test, expect, beforeEach, mock } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: String(q), params: [] as any[] }; }
};

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  handlers: [] as { match: string; rows: any[] }[],
  account: null as any,
  setPmCalls: [] as any[],
  setAutoTopupCalls: [] as any[],
  audits: [] as any[],
  piRetrieve: null as null | ((id: string, opts: any) => Promise<any>),
  siRetrieve: null as null | ((id: string, opts: any) => Promise<any>),
  detachCalls: [] as string[],
  detachImpl: null as null | ((id: string) => Promise<any>),
  pmList: null as null | ((args: any) => Promise<any>),
  pmRetrieve: null as null | ((id: string) => Promise<any>),
  customerUpdates: [] as any[],
};

mock.module('./db/client', () => {
  const db: any = {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      for (const h of state.handlers) if (r.sql.includes(h.match)) return h.rows;
      return [];
    },
  };
  // Card mutations run under a per-org lock in a transaction; the fake runs
  // the body inline against the same query log.
  db.transaction = async (fn: any) => fn(db);
  return { db };
});

// paymentMethods fires the tier evaluator after saving a card; stub it so the real
// engine (which imports addCredits from the mocked ./credits below) isn't loaded.
mock.module('./tierUpgrade', () => ({
  maybeEvaluateOrg: async () => {},
  grantCardMilestone: async () => {},
}));

mock.module('./credits', () => ({
  getAccount: async (orgId: string) => state.account ?? {
    orgId, balanceMicros: 0, autoTopupEnabled: false, autoTopupThresholdMicros: null,
    autoTopupAmountMicros: null, autoTopupPaymentMethodId: null,
    autoTopupSuspendedAt: null, autoTopupSuspendedReason: null, negativeSince: null,
  },
  setAutoTopup: async (...a: any[]) => { state.setAutoTopupCalls.push(a); },
  setAutoTopupPaymentMethod: async (...a: any[]) => { state.setPmCalls.push(a); },
}));

mock.module('./billingOrders', () => ({
  billingAudit: async (row: any) => { state.audits.push(row); },
}));

mock.module('./stripe', () => ({
  getStripe: () => ({
    paymentIntents: { retrieve: async (id: string, opts: any) => (state.piRetrieve ? state.piRetrieve(id, opts) : null) },
    setupIntents: { retrieve: async (id: string, opts: any) => (state.siRetrieve ? state.siRetrieve(id, opts) : null) },
    customers: { update: async (id: string, args: any) => { state.customerUpdates.push([id, args]); return { id }; } },
    paymentMethods: {
      detach: async (id: string) => {
        state.detachCalls.push(id);
        if (state.detachImpl) return state.detachImpl(id);
        return { id };
      },
      list: async (args: any) => (state.pmList ? state.pmList(args) : { data: [], has_more: false }),
      retrieve: async (id: string) => (state.pmRetrieve ? state.pmRetrieve(id) : { id, customer: 'cus_1' }),
    },
  }),
}));

const {
  listPaymentMethods, listPaymentMethodsPage, getPaymentMethod, getPaymentMethodById, hasSavedCard,
  recordPaymentMethod, captureCardFromCheckoutSession, captureCardFromSetupSession,
  claimCardFromSetupSession, setDefaultPaymentMethod, syncPaymentMethodsFromStripe,
  detachPaymentMethod, markPaymentMethodGone, cardPublic,
} = await import('./paymentMethods');

const ROW = {
  id: 'pm_row1', org_id: 'org_a', stripe_payment_method_id: 'pm_stripe1', stripe_customer_id: 'cus_1',
  brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, fingerprint: 'fp_visa', is_default: true,
  detached_at: null, created_at: new Date(),
};

const CARD = {
  id: 'pm_row1', orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
  brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030, fingerprint: 'fp_visa', isDefault: true,
  detachedAt: null as Date | null, createdAt: new Date(),
};

// A paid session that DID ask Stripe to keep the card. Only sessions created
// before purchases stopped saving cards look like this.
const legacyPi = (extra: any = {}) => ({
  id: 'pi_1', customer: 'cus_1', setup_future_usage: 'off_session',
  payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, fingerprint: 'fp_visa' } },
  ...extra,
});

beforeEach(() => {
  state.queries = [];
  state.handlers = [];
  state.account = null;
  state.setPmCalls = [];
  state.setAutoTopupCalls = [];
  state.audits = [];
  state.piRetrieve = null;
  state.siRetrieve = null;
  state.detachCalls = [];
  state.detachImpl = null;
  state.pmList = null;
  state.pmRetrieve = null;
  state.customerUpdates = [];
});

// ── reads ─────────────────────────────────────────────────────────────────

test('listPaymentMethods filters out detached rows and puts the default first', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const cards = await listPaymentMethods('org_a');
  expect(cards).toHaveLength(1);
  expect(cards[0].last4).toBe('4242');
  const q = state.queries[0];
  expect(q.sql).toContain('detached_at IS NULL');
  expect(q.sql).toContain('ORDER BY is_default DESC');
});

test('getPaymentMethod is org-scoped', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  await getPaymentMethod('org_a', 'pm_row1');
  expect(state.queries[0].params).toEqual(['org_a', 'pm_row1']);
});

test('hasSavedCard is a bounded existence probe', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [{ ok: 1 }] }];
  expect(await hasSavedCard('org_a')).toBe(true);
  expect(state.queries[0].sql).toContain('LIMIT 1');
  state.handlers = [];
  expect(await hasSavedCard('org_a')).toBe(false);
});

test('cardPublic never leaks the Stripe pm_ handle', () => {
  const pub = cardPublic(CARD)!;
  expect(pub).not.toHaveProperty('stripePaymentMethodId');
  expect(pub).not.toHaveProperty('stripeCustomerId');
  expect(Object.keys(pub).sort()).toEqual(['brand', 'created_at', 'exp_month', 'exp_year', 'id', 'is_default', 'last4']);
  expect(cardPublic(null)).toBeNull();
});

// ── upsert ────────────────────────────────────────────────────────────────

test('recordPaymentMethod writes ONLY card metadata — no PAN, no CVC, no token', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({
    orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1',
    brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030,
    // Anything else a caller might hand us is simply not part of the signature.
  } as any);
  const q = state.queries[0];
  expect(q.sql).toContain('INSERT INTO billing_payment_methods');
  expect(q.sql).not.toMatch(/\bnumber\b|\bcvc\b|\bpan\b/i);
  expect(q.params).toEqual(expect.arrayContaining(['org_a', 'pm_stripe1', 'cus_1', 'visa', '4242', 12, 2030]));
});

test('recordPaymentMethod dedups on the pm_ id and REVIVES a previously removed card', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({ orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1' });
  const q = state.queries[0];
  expect(q.sql).toContain('ON CONFLICT (stripe_payment_method_id) DO UPDATE');
  expect(q.sql).toContain('detached_at = NULL');
});

test('is_default is computed as "the org has no other active card"', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({ orgId: 'org_a', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_1' });
  expect(state.queries[0].sql).toContain('NOT EXISTS');
  // Two concurrent first cards can both see NOT EXISTS as true, so the insert is
  // followed by a heal, under the org's card lock, that leaves exactly one default.
  expect(state.queries.some((q: any) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
  expect(state.queries.some((q: any) => q.sql.includes('ORDER BY is_default DESC'))).toBe(true);
});

test('a pm_ id already owned by ANOTHER org is REFUSED, not silently rewritten', async () => {
  // The ON CONFLICT ... WHERE org_id = EXCLUDED.org_id matches nothing → no row back.
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [] }];
  await expect(recordPaymentMethod({ orgId: 'org_evil', stripePaymentMethodId: 'pm_stripe1', stripeCustomerId: 'cus_9' }))
    .rejects.toThrow(/cross-tenant/);
  expect(state.queries[0].sql).toContain('billing_payment_methods.org_id = EXCLUDED.org_id');
});

test('garbage brand/expiry values are normalised to NULL instead of poisoning the row', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({
    orgId: 'org_a', stripePaymentMethodId: 'pm_x', stripeCustomerId: 'cus_1',
    brand: 'x'.repeat(500), last4: '', expMonth: 1.5 as any, expYear: NaN as any,
  });
  const p = state.queries[0].params;
  expect(p).toContain(null);
  expect(p).not.toContain(1.5);
  expect(p.some((v: any) => typeof v === 'string' && v.length > 64)).toBe(false);
});

// ── buying credits must NOT store a card ──────────────────────────────────

test('a PLAIN purchase stores NOTHING — no setup_future_usage means no card on file', async () => {
  // This is the whole point of the flow change: paying once is not consent to
  // keep the instrument. The PI carries a payment method, and we still skip it.
  state.piRetrieve = async (id: string) => ({
    id, customer: 'cus_1',
    payment_method: { id: 'pm_oneshot', type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } },
  });
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved).toBeNull();
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO billing_payment_methods'))).toBe(false);
  expect(state.setPmCalls).toHaveLength(0);
});

// ── capture from a LEGACY completed checkout ──────────────────────────────
// Sessions created before the flow change still carry setup_future_usage and
// really do attach a reusable card at Stripe, so those keep being recorded — a
// card attached at Stripe but invisible in the dashboard is worse.

test('capture retrieves the PI with the payment method expanded and stores the card', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.piRetrieve = async (id: string, opts: any) => {
    expect(id).toBe('pi_1');
    expect(opts.expand).toContain('payment_method');
    return legacyPi();
  };
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved?.id).toBe('pm_row1');
  // Nothing was pointed at yet, so auto top-up gets wired to the new card.
  expect(state.setPmCalls).toEqual([['org_a', 'pm_row1']]);
});

test('capture does NOT re-point an EXISTING auto-topup selection', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_chosen', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  state.piRetrieve = async () => legacyPi();
  await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(state.setPmCalls).toHaveLength(0);
});

test('capture skips a NON-card payment method (the sweep can only charge cards)', async () => {
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_1', setup_future_usage: 'off_session', payment_method: { id: 'pm_sepa', type: 'sepa_debit' } });
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved).toBeNull();
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO billing_payment_methods'))).toBe(false);
});

test('capture is a no-op without an org or a PaymentIntent', async () => {
  expect(await captureCardFromCheckoutSession({ id: 'cs_1', metadata: {} })).toBeNull();
  expect(await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' } })).toBeNull();
  expect(state.queries).toHaveLength(0);
});

test('capture NEVER throws — a failure here must not retry a webhook whose grant landed', async () => {
  state.piRetrieve = async () => { throw new Error('Stripe timeout'); };
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved).toBeNull();
  expect(state.audits.map((a: any) => a.action)).toContain('billing.card_capture_failed');
});

test('capture tolerates a PI where the payment method is only an id (no expansion)', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.piRetrieve = async (id: string) => ({ id, customer: 'cus_1', setup_future_usage: 'off_session', payment_method: 'pm_stripe1' });
  const saved = await captureCardFromCheckoutSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, payment_intent: 'pi_1' });
  expect(saved?.id).toBe('pm_row1');
});

// ── capture from the ADD-CARD flow (mode:'setup') ─────────────────────────

test('setup capture stores the card off the SetupIntent and funds auto top-up when nothing is wired', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.siRetrieve = async (id: string, opts: any) => {
    expect(id).toBe('si_1');
    expect(opts.expand).toContain('payment_method');
    return { id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2030, fingerprint: 'fp_visa' } } };
  };
  const saved = await captureCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  expect(saved?.id).toBe('pm_row1');
  expect(state.setPmCalls).toEqual([['org_a', 'pm_row1']]);
  // The fingerprint is what makes the same card idempotent across handles.
  expect(state.queries.find((q: any) => q.sql.includes('INSERT INTO'))!.params).toContain('fp_visa');
});

test('claim reports a card the org ALREADY had, measured before the row is collapsed', async () => {
  // Re-adding a saved card is a no-op that looks exactly like a failure unless
  // the UI is told, so the answer has to be read before the record path merges
  // the new handle into the existing row.
  state.handlers = [{ match: 'AND fingerprint =', rows: [ROW] }];
  state.siRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_stripe_NEW', type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } } });
  const res = await claimCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  expect(res.alreadyOnFile).toBe(true);
  expect(res.card?.id).toBe('pm_row1');
});

test('claim does NOT call a card "already added" when the row is the webhook\'s own write', async () => {
  // The setup-mode checkout.session.completed handler captures the same session
  // and almost always lands before the browser returns, so by claim time a row
  // for THIS pm_ id already exists. Counting it made every first-time add on an
  // org with zero cards report "This payment method was already added."
  // Same handle => same card => not a re-add.
  state.handlers = [
    { match: 'AND fingerprint =', rows: [ROW] },
    { match: 'INSERT INTO billing_payment_methods', rows: [ROW] },
  ];
  state.siRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } } });
  const res = await claimCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  expect(res.alreadyOnFile).toBe(false);
  expect(res.card?.id).toBe('pm_row1');
});

test('claim is idempotent: a refresh of the return page still reports the card as new', async () => {
  // Same shape as the webhook race, but the duplicate is the FIRST claim rather
  // than the webhook. Re-claiming must not flip the answer either.
  state.handlers = [
    { match: 'AND fingerprint =', rows: [ROW] },
    { match: 'INSERT INTO billing_payment_methods', rows: [ROW] },
  ];
  state.siRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } } });
  const first = await claimCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  const again = await claimCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  expect(first.alreadyOnFile).toBe(false);
  expect(again.alreadyOnFile).toBe(false);
});

test('claim reports a genuinely NEW card as new', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  state.siRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: { id: 'pm_stripe1', type: 'card', card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } } });
  const res = await claimCardFromSetupSession({ id: 'cs_1', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' });
  expect(res.alreadyOnFile).toBe(false);
  expect(res.card?.id).toBe('pm_row1');
});

test('replaying an OLD add-card session never repoints the live card at a detached method', async () => {
  // Session S1 added a card; S2 re-added the same card, which collapsed the row
  // onto S2's method and detached S1's at Stripe. Replaying S1 (a bookmarked
  // return link, a resent webhook) hands back that detached method: it must not
  // overwrite the live row nor detach the method that row now uses.
  state.handlers = [{ match: 'AND fingerprint =', rows: [{ ...ROW, stripe_payment_method_id: 'pm_stripe_NEW' }] }];
  state.siRetrieve = async (id: string) => ({ id, customer: 'cus_1', payment_method: {
    id: 'pm_stripe_OLD', type: 'card', customer: null, card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } } });
  const res = await claimCardFromSetupSession({ id: 'cs_old', mode: 'setup', metadata: { org_id: 'org_a' }, setup_intent: 'si_old' });
  expect(res.alreadyOnFile).toBe(true);
  expect(state.queries.some((q: any) => q.sql.includes('SET\n        stripe_payment_method_id') || /UPDATE billing_payment_methods SET\s+stripe_payment_method_id/.test(q.sql))).toBe(false);
  expect(state.queries.some((q: any) => q.sql.includes('INSERT INTO billing_payment_methods'))).toBe(false);
  expect(state.detachCalls).toHaveLength(0);
});

test('setup capture NEVER throws and audits the miss', async () => {
  state.siRetrieve = async () => { throw new Error('Stripe timeout'); };
  expect(await captureCardFromSetupSession({ id: 'cs_1', metadata: { org_id: 'org_a' }, setup_intent: 'si_1' })).toBeNull();
  expect(state.audits.map((a: any) => a.action)).toContain('billing.card_capture_failed');
});

// ── one card, one row ─────────────────────────────────────────────────────

test('re-adding the SAME card under a new pm_ handle updates the existing row instead of duplicating it', async () => {
  // The bug this kills: every checkout minted a fresh PaymentMethod for the same
  // physical card, and each one became its own row in the dashboard.
  state.handlers = [{ match: 'AND fingerprint =', rows: [ROW] }];
  const card = await recordPaymentMethod({
    orgId: 'org_a', stripePaymentMethodId: 'pm_stripe_NEW', stripeCustomerId: 'cus_1',
    brand: 'visa', last4: '4242', fingerprint: 'fp_visa',
  });
  expect(card.id).toBe('pm_row1');                       // same row, not a second one
  const sqls = state.queries.map((q: any) => q.sql).join('\n');
  expect(sqls).not.toContain('INSERT INTO billing_payment_methods');
  expect(sqls).toContain('SET\n        stripe_payment_method_id');
  // The now-redundant PaymentMethod is detached at Stripe so the next sync
  // cannot resurrect it.
  expect(state.detachCalls).toEqual(['pm_stripe1']);
});

test('a card with no fingerprint is never collapsed into another row', async () => {
  state.handlers = [{ match: 'INSERT INTO billing_payment_methods', rows: [ROW] }];
  await recordPaymentMethod({ orgId: 'org_a', stripePaymentMethodId: 'pm_x', stripeCustomerId: 'cus_1' });
  // No fingerprint → no twin lookup at all, straight to the insert.
  expect(state.queries[0].sql).toContain('INSERT INTO billing_payment_methods');
  expect(state.detachCalls).toHaveLength(0);
});

test('sync collapses duplicate Stripe cards to one and keeps the auto-topup card as the survivor', async () => {
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  // Three PaymentMethods, one physical card. pm_stripe1 is the one our row (and
  // auto top-up) already points at, even though it is not the newest.
  state.pmList = async () => ({
    has_more: false,
    data: [
      { id: 'pm_dup_new', type: 'card', created: 300, card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } },
      { id: 'pm_stripe1', type: 'card', created: 100, card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } },
      { id: 'pm_dup_mid', type: 'card', created: 200, card: { brand: 'visa', last4: '4242', fingerprint: 'fp_visa' } },
    ],
  });
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const res = await syncPaymentMethodsFromStripe('org_a', 'cus_1');
  expect(state.detachCalls.sort()).toEqual(['pm_dup_mid', 'pm_dup_new']);
  expect(res.duplicatesRemoved).toBe(2);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.payment_methods_synced');
});

test('sync does NOT prune rows when Stripe truncated the list', async () => {
  // Deciding "gone at Stripe" from a partial page would detach live cards.
  state.pmList = async () => ({ has_more: true, data: [{ id: 'pm_other', type: 'card', created: 1, card: { fingerprint: 'fp_other' } }] });
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const res = await syncPaymentMethodsFromStripe('org_a', 'cus_1');
  expect(res.prunedRows).toBe(0);
});

// ── the default card ──────────────────────────────────────────────────────

test('setting the default moves the flag, the auto-topup pointer and Stripe together', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const card = await setDefaultPaymentMethod('org_a', 'pm_row1');
  expect(card?.isDefault).toBe(true);
  // ONE statement flips every row, so no window exists with two defaults.
  const upd = state.queries.find((q: any) => q.sql.includes('SET is_default = (id ='))!;
  expect(upd.sql).toContain('detached_at IS NULL');
  expect(state.setPmCalls).toEqual([['org_a', 'pm_row1']]);
  expect(state.customerUpdates[0][1].invoice_settings.default_payment_method).toBe('pm_stripe1');
  expect(state.audits.map((a: any) => a.action)).toContain('billing.payment_method_default_set');
});

test('a detached or foreign card can never become the default', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [{ ...ROW, detached_at: new Date() }] }];
  expect(await setDefaultPaymentMethod('org_a', 'pm_row1')).toBeNull();
  state.handlers = [];
  expect(await setDefaultPaymentMethod('org_a', 'pm_nope')).toBeNull();
  expect(state.setPmCalls).toHaveLength(0);
});

test('the card list is paginated with a total, never returned unbounded', async () => {
  state.handlers = [
    { match: 'COUNT(*)', rows: [{ n: 7 }] },
    { match: 'FROM billing_payment_methods', rows: [ROW] },
  ];
  const page = await listPaymentMethodsPage('org_a', { limit: 5, offset: 5 });
  expect(page.total).toBe(7);
  const q = state.queries[1];
  expect(q.sql).toContain('LIMIT');
  expect(q.sql).toContain('OFFSET');
  expect(q.params).toEqual(['org_a', 5, 5]);
});

// ── removal ───────────────────────────────────────────────────────────────

test('detach removes at Stripe, soft-detaches the row, and audits', async () => {
  const r = await detachPaymentMethod('org_a', CARD);
  expect(state.detachCalls).toEqual(['pm_stripe1']);
  const upd = state.queries.find((q: any) => q.sql.includes('detached_at = COALESCE'))!;
  expect(upd.sql).toContain('is_default = false');
  expect(upd.params).toEqual(['pm_row1', 'org_a']);
  expect(r.autoTopupDisabled).toBe(false);
  expect(state.audits.map((a: any) => a.action)).toContain('billing.payment_method_detached');
});

test('the row is SOFT-detached, never deleted (a historical attempt must still resolve)', async () => {
  await detachPaymentMethod('org_a', CARD);
  const all = state.queries.map((q: any) => q.sql).join('\n');
  expect(all).not.toContain('DELETE FROM billing_payment_methods');
});

test('removing the AUTO-TOPUP card turns auto top-up off and PRESERVES threshold + amount', async () => {
  state.account = {
    orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true,
    autoTopupThresholdMicros: 10_000_000, autoTopupAmountMicros: 50_000_000,
  };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(state.setPmCalls).toEqual([['org_a', null]]);
  // enabled=false, but the numbers survive so re-adding a card restores the setup.
  expect(state.setAutoTopupCalls).toEqual([['org_a', false, 10_000_000, 50_000_000]]);
  expect(r.autoTopupDisabled).toBe(true);
  expect(r.reason).toContain('auto top-up was turned off');
});

test('auto top-up is NOT silently re-pointed at another saved card', async () => {
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: true, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  await detachPaymentMethod('org_a', CARD);
  // The ONLY pointer write is the clear. Charging a card the customer never
  // nominated for recurring use is worse than switching the feature off.
  expect(state.setPmCalls).toEqual([['org_a', null]]);
});

test('removing a card that auto top-up merely POINTED at (disabled) reports it without disabling', async () => {
  state.account = { orgId: 'org_a', autoTopupPaymentMethodId: 'pm_row1', autoTopupEnabled: false, autoTopupThresholdMicros: 1, autoTopupAmountMicros: 1 };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(r.autoTopupDisabled).toBe(false);
  expect(r.reason).toContain('no card');
  expect(state.setAutoTopupCalls).toHaveLength(0);
});

test('a card already gone at Stripe (resource_missing) still detaches locally', async () => {
  state.detachImpl = async () => { const e: any = new Error('No such PaymentMethod'); e.code = 'resource_missing'; throw e; };
  const r = await detachPaymentMethod('org_a', CARD);
  expect(r.alreadyGoneAtStripe).toBe(true);
  expect(state.queries.some((q: any) => q.sql.includes('detached_at = COALESCE'))).toBe(true);
});

test('any OTHER Stripe error aborts the detach (the local row must not diverge silently)', async () => {
  state.detachImpl = async () => { const e: any = new Error('rate limited'); e.code = 'rate_limit'; throw e; };
  await expect(detachPaymentMethod('org_a', CARD)).rejects.toThrow('rate limited');
  expect(state.queries).toHaveLength(0);
});

test('removing the same card twice at once succeeds both times instead of failing the second', async () => {
  // Stripe refuses to detach a payment method that is no longer attached.
  let attached = true;
  state.detachImpl = async () => {
    if (!attached) {
      const e: any = new Error('The payment method you provided is not attached to a customer so detachment is impossible.');
      e.type = 'StripeInvalidRequestError'; e.code = 'payment_method_unexpected_state';
      throw e;
    }
    attached = false;
    await Bun.sleep(5);
    return { id: 'pm_stripe1', customer: null };
  };
  state.pmRetrieve = async (id: string) => ({ id, customer: attached ? 'cus_1' : null });
  const results = await Promise.allSettled([detachPaymentMethod('org_a', CARD), detachPaymentMethod('org_a', CARD)]);
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
});

test('removing the default promotes a remaining card so the org is never default-less', async () => {
  await detachPaymentMethod('org_a', CARD);
  // Decided under the card lock, not from the caller's copy of the card.
  expect(state.queries.some((q: any) => q.sql.includes('pg_advisory_xact_lock'))).toBe(true);
  expect(state.queries.some((q: any) => q.sql.includes('ORDER BY is_default DESC'))).toBe(true);
});

test('removing a non-default card does not touch defaults', async () => {
  await detachPaymentMethod('org_a', { ...CARD, isDefault: false });
  expect(state.queries.some((q: any) => q.sql.includes('SET is_default = true'))).toBe(false);
});

test('markPaymentMethodGone detaches without any Stripe round-trip', async () => {
  await markPaymentMethodGone('pm_row1');
  expect(state.detachCalls).toHaveLength(0);
  expect(state.queries[0].sql).toContain('detached_at = COALESCE');
});

test('getPaymentMethodById is NOT org-filtered (the sweep already trusts its source row)', async () => {
  state.handlers = [{ match: 'FROM billing_payment_methods', rows: [ROW] }];
  const c = await getPaymentMethodById('pm_row1');
  expect(c!.orgId).toBe('org_a');            // caller asserts the pairing
  expect(state.queries[0].params).toEqual(['pm_row1']);
});
