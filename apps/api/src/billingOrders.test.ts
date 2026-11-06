// Durable purchase quotes — the validation gate and the state machine.
//
// The headline case is the PROVEN money-loss bug: a credit pack authored with a
// non-numeric bonus_pct produced credit_micros = NaN, Stripe charged the customer,
// and the webhook's `!(creditMicros > 0)` branch logged a warn and returned 200 —
// paid, zero credit, no retry, no alert. validateQuote() is what makes that
// unreachable, so it is tested exhaustively.
//
// Mocking note: bun's mock.module is process-global. This file mocks only
// ./db/client and ./config; run it PER FILE (`bun test src/billingOrders.test.ts`).

import { test, expect, beforeEach, mock } from 'bun:test';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

const dialect = new PgDialect();
const rendered = (q: any) => {
  try { return dialect.sqlToQuery(q); } catch { return { sql: '', params: [] as any[] }; }
};

const state: any = {
  queries: [] as { sql: string; params: any[] }[],
  rows: [] as any[],
  rowsFor: null as null | ((text: string) => any[]),
};

mock.module('./db/client', () => ({
  db: {
    execute: async (q: any) => {
      const r = rendered(q);
      state.queries.push(r);
      return state.rowsFor ? state.rowsFor(r.sql) : state.rows;
    },
  },
}));

// SNAPSHOT before mocking — a factory that reads back through the mocked
// namespace recurses into itself forever.
const cfg = { ...(await import('./config')) };
mock.module('./config', () => ({ ...cfg, cfgNumber: (k: string) => (k === 'billing.order_ttl_hours' ? 72 : cfg.cfgNumber(k)) }));

const {
  validateQuote, createOrder, attachSession, getOrderBySession, getOrderById,
  markOrderState, expireStaleOrders, listOrders, billingAudit,
  MAX_CHARGE_CENTS, MAX_CREDIT_MICROS,
} = await import('./billingOrders');

beforeEach(() => {
  state.queries = [];
  state.rows = [];
  state.rowsFor = null;
});

const ORDER_ROW = {
  id: 'bo_1', org_id: 'org_a', stripe_session_id: 'cs_1', stripe_customer_id: 'cus_1',
  pack_id: 'starter', quoted_charge_cents: 1000, quoted_credit_micros: 10_000_000,
  currency: 'usd', pack_snapshot: { id: 'starter', usd: 10 }, state: 'quoted',
  created_by: 'u_1', created_at: new Date(), updated_at: new Date(),
};

// ── validateQuote: the money-loss gate ────────────────────────────────────

test('a sane quote passes', () => {
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros: 10_000_000 })).toBeNull();
});

test('a BONUS pack (credit > charge) passes — the strict credit<=charge rule would break it', () => {
  // $50 pack, 20% bonus → charge $50, grant $60. Legitimate, and the reason the
  // webhook cannot simply assert credit <= amount_total.
  expect(validateQuote({ usd: 50, chargeCents: 5000, creditMicros: 60_000_000 })).toBeNull();
});

test('NaN credit (bonus_pct:"oops") is REFUSED — the proven charged-but-not-credited case', () => {
  const usd = 10;
  const creditMicros = Math.round(usd * (1 + (('oops' as any) / 100)) * 1_000_000); // NaN
  expect(Number.isNaN(creditMicros)).toBe(true);
  expect(validateQuote({ usd, chargeCents: 1000, creditMicros })).toContain('credit amount');
});

test('negative credit (bonus_pct:-200) is REFUSED', () => {
  const creditMicros = Math.round(10 * (1 + -200 / 100) * 1_000_000);  // -10_000_000
  expect(creditMicros).toBeLessThan(0);
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros })).toContain('credit amount');
});

test('zero credit (bonus_pct:-100) is REFUSED', () => {
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros: 0 })).toContain('credit amount');
});

test('Infinity credit is REFUSED', () => {
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros: Infinity })).toContain('credit amount');
});

test('astronomically huge bonus_pct is REFUSED (past the safe-integer / range bound)', () => {
  const creditMicros = Math.round(10 * (1 + 1e15 / 100) * 1_000_000);   // 1e20, unsafe
  expect(Number.isSafeInteger(creditMicros)).toBe(false);
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros })).toContain('credit amount');
});

test('credit just past MAX_CREDIT_MICROS is REFUSED, exactly at it passes', () => {
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros: MAX_CREDIT_MICROS + 1 })).toContain('out of range');
  expect(validateQuote({ usd: 10, chargeCents: 1000, creditMicros: MAX_CREDIT_MICROS })).toBeNull();
});

test('non-finite / non-positive pack price is REFUSED', () => {
  for (const usd of [NaN, Infinity, -1, 0, '10' as any, null as any, undefined as any]) {
    expect(validateQuote({ usd, chargeCents: 1000, creditMicros: 10_000_000 })).toContain('price');
  }
});

test('fractional or non-positive chargeCents is REFUSED', () => {
  expect(validateQuote({ usd: 10, chargeCents: 1000.5, creditMicros: 10_000_000 })).toContain('charge amount');
  expect(validateQuote({ usd: 10, chargeCents: 0, creditMicros: 10_000_000 })).toContain('charge amount');
  expect(validateQuote({ usd: 10, chargeCents: -1000, creditMicros: 10_000_000 })).toContain('charge amount');
  expect(validateQuote({ usd: 10, chargeCents: NaN, creditMicros: 10_000_000 })).toContain('charge amount');
});

test('chargeCents past Stripe\'s single-payment ceiling is REFUSED', () => {
  expect(validateQuote({ usd: 1e7, chargeCents: MAX_CHARGE_CENTS + 1, creditMicros: 10_000_000 }))
    .toContain('maximum single payment');
});

// ── createOrder ───────────────────────────────────────────────────────────

test('createOrder persists the frozen quote and returns it', async () => {
  state.rows = [ORDER_ROW];
  const o = await createOrder({
    orgId: 'org_a', packId: 'starter', quotedChargeCents: 1000,
    quotedCreditMicros: 10_000_000, packSnapshot: { id: 'starter', usd: 10 }, createdBy: 'u_1',
  });
  expect(o.id).toBe('bo_1');
  expect(o.quotedCreditMicros).toBe(10_000_000);
  expect(o.quotedChargeCents).toBe(1000);
  const q = state.queries[0];
  expect(q.sql).toContain('INSERT INTO billing_orders');
  expect(q.params).toContain('org_a');
  expect(q.params).toContain(10_000_000);
  expect(q.sql).toContain("'quoted'");            // initial state
});

test('createOrder REFUSES an invalid quote before it can reach the DB', async () => {
  await expect(createOrder({
    orgId: 'org_a', packId: 'bad', quotedChargeCents: 1000, quotedCreditMicros: NaN,
  })).rejects.toThrow(/refusing to persist an invalid quote/);
  expect(state.queries).toHaveLength(0);          // nothing was written
});

test('createOrder lower-cases the currency (the webhook compares case-sensitively)', async () => {
  state.rows = [ORDER_ROW];
  await createOrder({ orgId: 'org_a', packId: 'p', quotedChargeCents: 100, quotedCreditMicros: 1_000_000, currency: 'USD' });
  expect(state.queries[0].params).toContain('usd');
});

// ── session binding + lookups ─────────────────────────────────────────────

test('attachSession only binds when the order has no session yet', async () => {
  await attachSession('bo_1', 'cs_9');
  expect(state.queries[0].sql).toContain('stripe_session_id IS NULL');
  expect(state.queries[0].params).toEqual(['cs_9', 'bo_1']);
});

test('getOrderBySession / getOrderById map the row and return null on a miss', async () => {
  state.rows = [ORDER_ROW];
  expect((await getOrderBySession('cs_1'))?.orgId).toBe('org_a');
  expect((await getOrderById('bo_1'))?.packId).toBe('starter');
  state.rows = [];
  expect(await getOrderBySession('cs_none')).toBeNull();
  expect(await getOrderById('bo_none')).toBeNull();
});

test('bigint-as-string from postgres is coerced to Number', async () => {
  state.rows = [{ ...ORDER_ROW, quoted_credit_micros: '60000000', quoted_charge_cents: '5000' }];
  const o = await getOrderBySession('cs_1');
  expect(o!.quotedCreditMicros).toBe(60_000_000);
  expect(o!.quotedChargeCents).toBe(5000);
});

// ── state machine ─────────────────────────────────────────────────────────

test('markOrderState emits the legal predecessors for the target state', async () => {
  state.rows = [{ id: 'bo_1' }];
  expect(await markOrderState('bo_1', 'granted')).toBe(true);
  const q = state.queries[0];
  expect(q.sql).toContain('state IN ($3, $4, $5, $6)');
  expect(q.params).toEqual(['granted', 'bo_1', 'quoted', 'paid', 'expired', 'held']);
});

test('markOrderState reports false when the row did not move (redelivery)', async () => {
  state.rows = [];
  expect(await markOrderState('bo_1', 'paid')).toBe(false);
});

test('a late redelivery cannot drag a refunded order back to granted', async () => {
  // The guard is in the WHERE clause: 'refunded' is not a legal predecessor of
  // 'granted', so the UPDATE matches nothing.
  state.rows = [{ id: 'bo_1' }];
  await markOrderState('bo_1', 'granted');
  expect(state.queries[0].params).not.toContain('refunded');
});

test('a refund AFTER a dispute is allowed, and so is a second refund', async () => {
  state.rows = [{ id: 'bo_1' }];
  await markOrderState('bo_1', 'refunded');
  expect(state.queries[0].params).toEqual(['refunded', 'bo_1', 'paid', 'granted', 'disputed', 'refunded', 'held']);
});

test('markOrderState("quoted") is a no-op — nothing may return to quoted', async () => {
  expect(await markOrderState('bo_1', 'quoted')).toBe(false);
  expect(state.queries).toHaveLength(0);
});

// ── expiry sweep ──────────────────────────────────────────────────────────

test('expireStaleOrders only touches quoted rows past the TTL, and reports the count', async () => {
  state.rows = [{ id: 'bo_1' }, { id: 'bo_2' }];
  expect(await expireStaleOrders()).toBe(2);
  const q = state.queries[0];
  expect(q.sql).toContain("state = 'quoted'");
  expect(q.sql).toContain('make_interval');
  expect(q.params).toContain(72);                 // billing.order_ttl_hours
});

test('expireStaleOrders bounds its own batch size', async () => {
  state.rows = [];
  await expireStaleOrders(999_999);
  expect(state.queries[0].params).toContain(5000);
  await expireStaleOrders(0);
  expect(state.queries[1].params).toContain(1);
});

test('listOrders clamps the limit', async () => {
  state.rows = [ORDER_ROW];
  await listOrders('org_a', 10_000);
  expect(state.queries[0].params).toContain(200);
});

// ── audit writer ──────────────────────────────────────────────────────────

test('billingAudit writes an audit_events row', async () => {
  await billingAudit({ orgId: 'org_a', action: 'billing.order_mismatch', resourceType: 'billing_order', resourceId: 'bo_1', status: 'error' });
  expect(state.queries[0].sql).toContain('INSERT INTO audit_events');
  expect(state.queries[0].params).toContain('billing.order_mismatch');
  expect(state.queries[0].params).toContain('error');
});

test('billingAudit NEVER throws — a failed audit must not turn a grant into a retry', async () => {
  state.rowsFor = () => { throw new Error('DB is down'); };
  await billingAudit({ orgId: 'org_a', action: 'x', resourceType: 'y', resourceId: 'z' });
  // reaching here without a throw is the assertion
  expect(true).toBe(true);
});
