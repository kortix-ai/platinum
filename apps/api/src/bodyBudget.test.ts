import { test, expect, beforeEach } from 'bun:test';
import { acquireBodyBudget, bodyBudgetStats, budgetBytesFor, BodyBudgetExhausted, BODY_BUDGET_BYTES, BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, BODY_BUDGET_FILE_READ_WAIT_MS, BODY_BUDGET_HEAD_PATIENCE_MS, _resetBodyBudgetForTests, _setHeadPatienceForTests } from './bodyBudget';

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

// ── The 2026-09-15/16 prod outage: every POST through the sandbox proxy failed
// for hours while GET/HEAD served normally. An absent Content-Length reserved
// the 128 MiB transport cap, so ten undeclared bodies held the whole 1.25 GiB
// budget, and FIFO admission parked every small request behind them.

test('an undeclared body pre-charges a slice, not the transport cap', () => {
  // The outage in one line: Number(null) is 0, 0 is not > 0, so the old call
  // site fell through to MAX_REQUEST_BODY_BYTES.
  expect(budgetBytesFor(Number(null), BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES))
    .toBe(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  expect(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES * 64).toBeLessThanOrEqual(BODY_BUDGET_BYTES);
});

test('settle returns what was over-reserved, so small bodies stop holding a cap-sized slice', async () => {
  const lease = await acquireBodyBudget(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  lease.settle(200);                       // what a /file/mkdir body really weighs
  expect(bodyBudgetStats().inUseBytes).toBe(200);
  expect(lease.heldBytes).toBe(200);
  lease();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
  lease.settle(999);                       // settling after release is a no-op
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a settle that frees room admits the waiters it unblocks', async () => {
  const big = await acquireBodyBudget(BODY_BUDGET_BYTES);
  const queued = acquireBodyBudget(1000, 5000);
  await Bun.sleep(20);
  expect(bodyBudgetStats().waiters).toBe(1);
  big.settle(1000);                        // the body was small after all
  const lease = await queued;              // ...so the waiter goes through now
  expect(bodyBudgetStats().waiters).toBe(0);
  big(); lease();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a settle that grows is accounted, never refused — the bytes already exist', async () => {
  const lease = await acquireBodyBudget(100);
  lease.settle(5_000_000);
  expect(bodyBudgetStats().inUseBytes).toBe(5_000_000);
  lease();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('the budget admits far more than ten concurrent undeclared proxy bodies', async () => {
  const leases = [];
  for (let i = 0; i < 64; i++) {
    const l = await acquireBodyBudget(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, 50);
    l.settle(512);                         // a real daemon call body
    leases.push(l);
  }
  expect(bodyBudgetStats().refused).toBe(0);
  expect(bodyBudgetStats().inUseBytes).toBe(64 * 512);
  for (const l of leases) l();
});

test('a timed-out head of the line does not strand the waiters behind it — the 2026-09-16 /files 503 stall', async () => {
  // A small long-lived lease keeps inUse > 0. A cap-sized request cannot fit
  // beside it and queues; a small request queues BEHIND it (FIFO) although it
  // would fit. When the big one times out, the small one must be admitted at
  // once — and a fresh small arrival must not join a queue the budget can serve.
  const small = await acquireBodyBudget(10);
  const big = acquireBodyBudget(BODY_BUDGET_BYTES, 100);
  const behind = acquireBodyBudget(10, 5000);
  await Bun.sleep(20);
  // Since the head-of-line change the small one is admitted past the giant at
  // once; the giant still times out alone and must leave a clean queue.
  expect(bodyBudgetStats().waiters).toBe(1);
  await expect(big).rejects.toBeInstanceOf(BodyBudgetExhausted);
  const t0 = Date.now();
  const rBehind = await behind;
  expect(Date.now() - t0).toBeLessThan(500);
  expect(bodyBudgetStats().waiters).toBe(0);
  const t1 = Date.now();
  const fresh = await acquireBodyBudget(10, 5000);
  expect(Date.now() - t1).toBeLessThan(50);
  expect(bodyBudgetStats().admitted).toBe(3);
  rBehind(); fresh(); small();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a cap-sized waiter does not block the smaller requests behind or after it — the 2026-09-17 /files 503 burst', async () => {
  const small = await acquireBodyBudget(10);                    // inUse > 0: the giant cannot fit
  const giant = acquireBodyBudget(BODY_BUDGET_BYTES, 3000);
  await Bun.sleep(10);
  expect(bodyBudgetStats().waiters).toBe(1);
  const t0 = Date.now();
  const behind = await acquireBodyBudget(10, 5000);             // fits beside `small`: admitted at once, past the giant
  expect(Date.now() - t0).toBeLessThan(50);
  expect(bodyBudgetStats().waiters).toBe(1);
  behind(); small();                                            // budget empty → the giant is admitted
  const g = await giant;
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_BYTES);
  expect(bodyBudgetStats().waiters).toBe(0);
  g();
});

test('a waiter that has waited its patience out gets the next free bytes; newcomers queue behind it', async () => {
  _setHeadPatienceForTests(30);
  const small = await acquireBodyBudget(10);
  const giant = acquireBodyBudget(BODY_BUDGET_BYTES, 5000);
  await Bun.sleep(60);                                          // the giant has waited its patience out
  const late = acquireBodyBudget(10, 5000);                     // must not pass it now
  await Bun.sleep(10);
  expect(bodyBudgetStats().waiters).toBe(2);
  small();                                                      // frees everything: the giant goes first
  const g = await giant;
  expect(bodyBudgetStats().waiters).toBe(1);
  g();
  const l = await late;                                         // then the newcomer
  l();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a file read fails fast within its bounded wait, strictly under the head-of-line threshold — the 15s /files hang', async () => {
  // The invariant that makes the stopgap safe: a file read gives up before it
  // can earn head-of-line priority and block other tenants' reads.
  expect(BODY_BUDGET_FILE_READ_WAIT_MS).toBeLessThan(BODY_BUDGET_HEAD_PATIENCE_MS);

  // Fill the budget so a new read cannot fit, then admit with the file-read wait.
  const hog = await acquireBodyBudget(BODY_BUDGET_BYTES);
  const t0 = Date.now();
  await expect(acquireBodyBudget(10, BODY_BUDGET_FILE_READ_WAIT_MS)).rejects.toBeInstanceOf(BodyBudgetExhausted);
  const waited = Date.now() - t0;
  expect(waited).toBeGreaterThanOrEqual(BODY_BUDGET_FILE_READ_WAIT_MS - 50);
  expect(waited).toBeLessThan(BODY_BUDGET_HEAD_PATIENCE_MS); // never the 15s hang, never past the head line
  hog();
});
