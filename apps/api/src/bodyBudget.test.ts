import { test, expect, beforeEach } from 'bun:test';
import { acquireBodyBudget, acquireBodyTransfer, bodyBudgetStats, budgetBytesFor, BodyBudgetExhausted, BODY_BUDGET_BYTES, BODY_BUDGET_MAX_ACTIVE_TRANSFERS, BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, BODY_BUDGET_STREAM_CHUNK_BYTES, directBudgetedResponseBody, _resetBodyBudgetForTests } from './bodyBudget';

beforeEach(() => _resetBodyBudgetForTests());

test('bodies within the budget are admitted at once, and released bytes come back', async () => {
  const r1 = await acquireBodyBudget(100);
  const r2 = await acquireBodyBudget(BODY_BUDGET_BYTES - 100);
  expect(bodyBudgetStats()).toMatchObject({ inUseBytes: BODY_BUDGET_BYTES, totalReservedBytes: BODY_BUDGET_BYTES, peakTotalReserved: BODY_BUDGET_BYTES });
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

test('an actual body larger than the shared ceiling is refused instead of silently clamped', async () => {
  await expect(acquireBodyBudget(BODY_BUDGET_BYTES * 3)).rejects.toBeInstanceOf(BodyBudgetExhausted);
  expect(bodyBudgetStats().inUseBytes).toBe(0);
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

test('a settle that fits the remaining budget is accounted', async () => {
  const lease = await acquireBodyBudget(100);
  lease.settle(5_000_000);
  expect(bodyBudgetStats().inUseBytes).toBe(5_000_000);
  lease();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a late unknown-length settlement never lets aggregate held bytes exceed the budget', async () => {
  const first = await acquireBodyBudget(BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  const rest = await acquireBodyBudget(BODY_BUDGET_BYTES - BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  // This is the real failure mode: bytes exist after the small pre-charge, but
  // clamping the individual lease hides an aggregate overcommitment.
  expect(() => first.settle(BODY_BUDGET_BYTES)).toThrow(BodyBudgetExhausted);
  expect(bodyBudgetStats().inUseBytes).toBeLessThanOrEqual(BODY_BUDGET_BYTES);
  first(); rest();
});

test('non-finite admission and settlement values cannot poison global accounting', async () => {
  await expect(acquireBodyBudget(Number.NaN)).rejects.toThrow('invalid body size');
  const lease = await acquireBodyBudget(0);
  expect(() => lease.settle(Number.POSITIVE_INFINITY)).toThrow('invalid settled body size');
  lease();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('a timed-out head waiter immediately lets a smaller follower use already-free capacity', async () => {
  const held = await acquireBodyBudget(BODY_BUDGET_BYTES - 100);
  const tooLarge = acquireBodyBudget(101, 20);
  const follower = acquireBodyBudget(100, 500);
  await expect(tooLarge).rejects.toBeInstanceOf(BodyBudgetExhausted);
  const admitted = await follower;
  expect(bodyBudgetStats().waiters).toBe(0);
  admitted(); held();
});

test('a direct file response preserves bytes and returns its lease after the bridge settles', async () => {
  const data = new Uint8Array(BODY_BUDGET_STREAM_CHUNK_BYTES * 2 + 1).fill(7);
  const lease = await acquireBodyBudget(data.byteLength);
  const server = Bun.serve({ port: 0, fetch: () => new Response(directBudgetedResponseBody(data, lease)) });
  try {
    const response = await fetch(`http://127.0.0.1:${server.port}`);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(data);
    expect(bodyBudgetStats().inUseBytes).toBe(0);
  } finally {
    server.stop(true);
  }
});

test('zero-byte transfer slots are bounded and wake one waiter on completion', async () => {
  const held = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_ACTIVE_TRANSFERS }, () => acquireBodyTransfer()));
  const queued = acquireBodyTransfer(500);
  await Bun.sleep(20);
  expect(bodyBudgetStats()).toMatchObject({ activeTransfers: BODY_BUDGET_MAX_ACTIVE_TRANSFERS, transferWaiters: 1,
    transferEnvelopeBytes: BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES,
    totalReservedBytes: BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES,
    peakTotalReserved: BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES });
  held[0]();
  const next = await queued;
  next();
  for (const release of held.slice(1)) release();
  expect(bodyBudgetStats().activeTransfers).toBe(0);
});

test('an aborted transfer waiter is removed immediately and does not consume a later slot', async () => {
  const held = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_ACTIVE_TRANSFERS }, () => acquireBodyTransfer()));
  const abort = new AbortController();
  const waiting = acquireBodyTransfer(500, abort.signal);
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(bodyBudgetStats().transferWaiters).toBe(0);
  for (const release of held) release();
  expect(bodyBudgetStats().activeTransfers).toBe(0);
});

test('a zero-wait transfer refusal never parks a native request behind the admission queue', async () => {
  const held = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_ACTIVE_TRANSFERS }, () => acquireBodyTransfer()));
  await expect(acquireBodyTransfer(0)).rejects.toBeInstanceOf(BodyBudgetExhausted);
  expect(bodyBudgetStats().transferWaiters).toBe(0);
  for (const release of held) release();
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

test('a front-owned transfer keeps the shared lease until its kernel owner settles', async () => {
  const { runWithTransportFrontOwner } = await import('./transportFrontContext');
  let deferred: (() => void) | undefined;
  const owner = {
    markBodyTransfer: () => true,
    settleBodyTransfer: (release: () => void) => { deferred = release; },
  };
  const release = await runWithTransportFrontOwner(owner, () => acquireBodyTransfer());
  expect(bodyBudgetStats().activeTransfers).toBe(1);
  release();
  expect(bodyBudgetStats().activeTransfers).toBe(1);
  deferred?.();
  expect(bodyBudgetStats().activeTransfers).toBe(0);
});

test('a front that cannot reserve transport capacity rolls back the body lease', async () => {
  const { runWithTransportFrontOwner } = await import('./transportFrontContext');
  await expect(runWithTransportFrontOwner({ markBodyTransfer: () => false, settleBodyTransfer: () => {} }, () => acquireBodyTransfer()))
    .rejects.toBeInstanceOf(BodyBudgetExhausted);
  expect(bodyBudgetStats().activeTransfers).toBe(0);
});

test('a timed-out head of the line does not strand the waiters behind it — the 2026-09-16 /files 503 stall', async () => {
  const small = await acquireBodyBudget(10);
  const big = acquireBodyBudget(BODY_BUDGET_BYTES, 100);
  const behind = acquireBodyBudget(10, 5000);
  await Bun.sleep(20);
  expect(bodyBudgetStats().waiters).toBe(2);
  await expect(big).rejects.toBeInstanceOf(BodyBudgetExhausted);
  const rBehind = await behind;
  expect(bodyBudgetStats().waiters).toBe(0);
  const fresh = await acquireBodyBudget(10, 5000);
  expect(bodyBudgetStats().admitted).toBe(3);
  rBehind(); fresh(); small();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});
