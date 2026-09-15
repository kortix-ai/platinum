import { test, expect, beforeEach } from 'bun:test';
import { acquireBodyBudget, bodyBudgetStats, budgetBytesFor, BodyBudgetExhausted, BODY_BUDGET_BYTES, _resetBodyBudgetForTests } from './bodyBudget';

beforeEach(() => _resetBodyBudgetForTests());

test('bodies within the budget are admitted at once, and released bytes come back', async () => {
  const r1 = await acquireBodyBudget(100);
  const r2 = await acquireBodyBudget(BODY_BUDGET_BYTES - 100);
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_BYTES);
  r1(); r1(); // idempotent
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_BYTES - 100);
  r2();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a body that does not fit waits its turn and is admitted when bytes free up, in arrival order', async () => {
  const hold = await acquireBodyBudget(BODY_BUDGET_BYTES);
  const order: string[] = [];
  const a = acquireBodyBudget(10, 5000).then((r) => { order.push('a'); return r; });
  const b = acquireBodyBudget(10, 5000).then((r) => { order.push('b'); return r; });
  await Bun.sleep(20);
  expect(bodyBudgetStats().waiters).toBe(2);
  hold();
  const [ra, rb] = await Promise.all([a, b]);
  expect(order).toEqual(['a', 'b']);
  ra(); rb();
});

test('past the wait it is refused with a Retry-After, not held forever — the 2026-09-15 climb, bounded', async () => {
  const hold = await acquireBodyBudget(BODY_BUDGET_BYTES);
  const t0 = Date.now();
  await expect(acquireBodyBudget(1, 100)).rejects.toBeInstanceOf(BodyBudgetExhausted);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(90);
  expect(bodyBudgetStats().refused).toBe(1);
  expect(bodyBudgetStats().waiters).toBe(0);
  hold();
});

test('a single body larger than the whole budget is clamped and runs alone rather than refused forever', async () => {
  const r = await acquireBodyBudget(BODY_BUDGET_BYTES * 3);
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_BYTES);
  r();
  expect(budgetBytesFor(Number.POSITIVE_INFINITY, 5)).toBe(5);
  expect(budgetBytesFor(undefined, 7)).toBe(7);
  expect(budgetBytesFor(42)).toBe(42);
});

test('the budget sits under the handover line', () => {
  expect(BODY_BUDGET_BYTES).toBeLessThan(3.0e9);
});
