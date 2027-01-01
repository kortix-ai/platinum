import { test, expect, beforeEach } from 'bun:test';
import {
  acquireBodyBudget, acquireBodyTransfer, bodyBudgetLimitsFromEnv, bodyBudgetStats, budgetBytesFor, BodyBudgetExhausted, parsePositiveInt,
  BODY_BUDGET_BYTES, BODY_BUDGET_MAX_ACTIVE_TRANSFERS, BODY_BUDGET_MAX_TRANSFERS_PER_ORG, BODY_BUDGET_MAX_WAITERS,
  BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES, _resetBodyBudgetForTests, _setHeadPatienceForTests,
} from './bodyBudget';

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
  // A refused growth ends the lease: a caller that lets the error escape
  // before its own release cannot strand the pre-charge forever.
  expect(first.heldBytes).toBe(0);
  expect(bodyBudgetStats().inUseBytes).toBe(BODY_BUDGET_BYTES - BODY_BUDGET_UNDECLARED_PRECHARGE_BYTES);
  first(); first.settle(10); rest();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

test('non-finite admission and settlement values cannot poison global accounting', async () => {
  await expect(acquireBodyBudget(Number.NaN)).rejects.toThrow('invalid body size');
  const lease = await acquireBodyBudget(0);
  expect(() => lease.settle(Number.POSITIVE_INFINITY)).toThrow('invalid settled body size');
  expect(() => lease.settle(-1)).toThrow('invalid settled body size');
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
  const small = await acquireBodyBudget(10);
  const big = acquireBodyBudget(BODY_BUDGET_BYTES, 100);
  const behind = acquireBodyBudget(10, 5000);
  await Bun.sleep(20);
  // Since the head-of-line change the small one is admitted past the giant at
  // once; the giant still times out alone and must leave a clean queue.
  expect(bodyBudgetStats().waiters).toBe(1);
  await expect(big).rejects.toBeInstanceOf(BodyBudgetExhausted);
  const rBehind = await behind;
  expect(bodyBudgetStats().waiters).toBe(0);
  const fresh = await acquireBodyBudget(10, 5000);
  expect(bodyBudgetStats().admitted).toBe(3);
  rBehind(); fresh(); small();
  expect(bodyBudgetStats().inUseBytes).toBe(0);
});

// ── STREAMED TRANSFER SLOTS ─────────────────────────────────────────────────

const MiB = 1024 * 1024;

/** Fill `n` slots spread over as few orgs as the per-org cap allows. */
async function fillTransfers(n: number, prefix = 'filler'): Promise<Array<() => void>> {
  const out: Array<() => void> = [];
  // Many SMALL orgs (16 each, under the small-org reserve), so the whole pool
  // can be filled; a few busy orgs stop short of it by design.
  for (let i = 0; i < n; i++) out.push(await acquireBodyTransfer(`${prefix}-${Math.floor(i / 16)}`));
  return out;
}

function expectIdle() {
  expect(bodyBudgetStats()).toMatchObject({ activeTransfers: 0, transferWaiters: 0, transferOrgs: 0, inUseBytes: 0, waiters: 0, totalReservedBytes: 0 });
}

test('the defaults: 256 slots, 64 per org, a 4 MiB envelope, and the byte budget still governs', () => {
  const d = bodyBudgetLimitsFromEnv({});
  expect(d).toEqual({
    budgetBytes: 1280 * MiB, waitMs: 15_000, maxWaiters: 512, maxActiveTransfers: 256,
    maxTransfersPerOrg: 64, reservedSmallOrgTransfers: 32, transferEnvelopeBytes: 4 * MiB, undeclaredPrechargeBytes: MiB,
  });
  expect(d.maxActiveTransfers * d.transferEnvelopeBytes).toBeLessThanOrEqual(d.budgetBytes);
  // This process runs with no overrides, so the exported constants are the defaults.
  if (!Object.keys(process.env).some((k) => k.startsWith('PT_BODY_BUDGET_'))) {
    expect([BODY_BUDGET_MAX_ACTIVE_TRANSFERS, BODY_BUDGET_MAX_TRANSFERS_PER_ORG, BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, BODY_BUDGET_MAX_WAITERS])
      .toEqual([256, 64, 4 * MiB, 512]);
  }
});

test('cap env values that are not positive integers fall back instead of disabling admission', () => {
  for (const bad of [undefined, '', '  ', 'abc', 'NaN', '0', '-5', '0.5', '1e309', 'Infinity', '9007199254740993']) {
    expect([bad, parsePositiveInt(bad, 7)]).toEqual([bad, 7]);
  }
  expect(parsePositiveInt(' 12 ', 7)).toBe(12);
  expect(parsePositiveInt('3.9', 7)).toBe(3);
  const zeroed = bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '0', PT_BODY_BUDGET_MAX_TRANSFERS_PER_ORG: '-1', PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES: 'NaN' });
  expect([zeroed.maxActiveTransfers, zeroed.maxTransfersPerOrg, zeroed.transferEnvelopeBytes]).toEqual([256, 64, 4 * MiB]);
  // The per-org default scales with the global cap and has a floor of 16.
  expect(bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '1024' }).maxTransfersPerOrg).toBe(256);
  expect(bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '40' }).maxTransfersPerOrg).toBe(16);
  // ...but never above the global cap.
  expect(bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '8' }).maxTransfersPerOrg).toBe(8);
  expect(bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '8', PT_BODY_BUDGET_MAX_TRANSFERS_PER_ORG: '100' }).maxTransfersPerOrg).toBe(8);
  // An envelope bigger than the budget would admit nothing, ever.
  expect(bodyBudgetLimitsFromEnv({ PT_BODY_BUDGET_BYTES: String(64 * MiB), PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES: String(128 * MiB) }).transferEnvelopeBytes).toBe(64 * MiB);
});

test('the environment reaches the exported caps', async () => {
  const proc = Bun.spawn([process.execPath, '-e',
    `const b = await import(${JSON.stringify(import.meta.dir + '/bodyBudget.ts')}); console.log(JSON.stringify([b.BODY_BUDGET_MAX_ACTIVE_TRANSFERS, b.BODY_BUDGET_MAX_TRANSFERS_PER_ORG, b.BODY_BUDGET_TRANSFER_ENVELOPE_BYTES]))`,
  ], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, PT_BODY_BUDGET_MAX_ACTIVE_TRANSFERS: '12', PT_BODY_BUDGET_MAX_TRANSFERS_PER_ORG: '3', PT_BODY_BUDGET_TRANSFER_ENVELOPE_BYTES: '1048576' } });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited, await new Response(proc.stderr).text()).toBe(0);
  expect(JSON.parse(out.trim())).toEqual([12, 3, 1048576]);
});

test('transfer slots are bounded and wake one waiter on completion', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const queued = acquireBodyTransfer('late', 500);
  await Bun.sleep(20);
  expect(bodyBudgetStats()).toMatchObject({ activeTransfers: BODY_BUDGET_MAX_ACTIVE_TRANSFERS, transferWaiters: 1,
    transferEnvelopeBytes: BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES,
    totalReservedBytes: BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES,
    peakActiveTransfers: BODY_BUDGET_MAX_ACTIVE_TRANSFERS });
  held[0]();
  const next = await queued;
  expect(bodyBudgetStats().activeTransfers).toBe(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  next();
  for (const release of held) release();
  expectIdle();
});

test('a double release never drifts the counters', async () => {
  const a = await acquireBodyTransfer('org-a');
  const b = await acquireBodyTransfer('org-a');
  a(); a(); a();
  expect(bodyBudgetStats()).toMatchObject({ activeTransfers: 1, perOrg: [{ orgId: 'org-a', active: 1, waiting: 0 }] });
  b(); b();
  expectIdle();
  const c = await acquireBodyTransfer('org-a');
  a(); b();   // stale releases from finished transfers must not free c's slot
  expect(bodyBudgetStats().activeTransfers).toBe(1);
  c();
  expectIdle();
});

test('an org at its cap is refused at once while other orgs are still admitted', async () => {
  const noisy = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_TRANSFERS_PER_ORG }, () => acquireBodyTransfer('noisy')));
  const t0 = Date.now();
  const refused = await acquireBodyTransfer('noisy', 5_000).catch((e) => e);
  expect(Date.now() - t0).toBeLessThan(50);
  expect(refused).toBeInstanceOf(BodyBudgetExhausted);
  expect(refused.reason).toBe('org-cap');
  expect(refused.retryAfterS).toBe(1);
  const quiet = await acquireBodyTransfer('quiet', 0);
  expect(bodyBudgetStats()).toMatchObject({ transfersRefused: 1, transfersRefusedOrgCap: 1, activeTransfers: BODY_BUDGET_MAX_TRANSFERS_PER_ORG + 1 });
  noisy[0]();
  const again = await acquireBodyTransfer('noisy', 0);   // one freed slot is usable again
  again(); quiet();
  for (const release of noisy) release();
  expectIdle();
});

test('a noisy org cannot fill the wait queue: its queued waiters count toward its cap', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const noisyWaiters = Array.from({ length: BODY_BUDGET_MAX_TRANSFERS_PER_ORG }, () => acquireBodyTransfer('noisy', 2_000));
  noisyWaiters.forEach((p) => p.catch(() => {}));
  await expect(acquireBodyTransfer('noisy', 2_000)).rejects.toMatchObject({ reason: 'org-cap' });
  const quiet = acquireBodyTransfer('quiet', 2_000);
  expect(bodyBudgetStats().transferWaiters).toBe(BODY_BUDGET_MAX_TRANSFERS_PER_ORG + 1);
  // Freeing enough slots for every waiter: the noisy org queued first and is
  // served first, until the pool's small-org reserve; the quiet org is served
  // then, not starved behind the rest of the noisy queue.
  for (let i = 0; i <= BODY_BUDGET_MAX_TRANSFERS_PER_ORG; i++) held[i]();
  const quietRelease = await quiet;
  // Everything else freed: the noisy org's remaining waiters are all admitted.
  for (const release of held) release();
  const noisy = await Promise.all(noisyWaiters);
  noisy.forEach((r) => r()); quietRelease();
  expectIdle();
});

// Four orgs at the per-org cap held the whole pool (4 x 64 = 256), and every
// other tenant's file transfer and worker-storage request was refused.
test('busy orgs together cannot take the whole transfer pool from everyone else', async () => {
  const held: Array<() => void> = [];
  for (const org of ['busy-a', 'busy-b', 'busy-c', 'busy-d']) {
    for (let i = 0; i < BODY_BUDGET_MAX_TRANSFERS_PER_ORG; i++) {
      const r = await acquireBodyTransfer(org, 0).catch(() => null);
      if (!r) break;
      held.push(r);
    }
  }
  expect(bodyBudgetStats().perOrg.find((o: any) => o.orgId === 'busy-a')?.active, 'one busy org still reaches its cap')
    .toBe(BODY_BUDGET_MAX_TRANSFERS_PER_ORG);
  const newcomer = await acquireBodyTransfer('newcomer', 0).catch((e) => e);
  expect(typeof newcomer, `a fifth org was refused with ${newcomer?.reason}`).toBe('function');
  (newcomer as () => void)();
  for (const r of held) r();
  expectIdle();
});

test('a null org shares one capped bucket', async () => {
  const held = await Promise.all(Array.from({ length: BODY_BUDGET_MAX_TRANSFERS_PER_ORG }, (_, i) => acquireBodyTransfer(i % 2 ? null : undefined)));
  await expect(acquireBodyTransfer(null)).rejects.toMatchObject({ reason: 'org-cap' });
  expect(bodyBudgetStats().perOrg[0]).toEqual({ orgId: null, active: BODY_BUDGET_MAX_TRANSFERS_PER_ORG, waiting: 0 });
  for (const release of held) release();
  expectIdle();
});

test('an aborted transfer waiter is removed immediately and does not consume a later slot', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const abort = new AbortController();
  // perOrg lists only the five busiest orgs; the org count is the bookkeeping.
  const orgsBefore = bodyBudgetStats().transferOrgs;
  const waiting = acquireBodyTransfer('aborter', 500, abort.signal);
  expect(bodyBudgetStats()).toMatchObject({ transferWaiters: 1, transferOrgs: orgsBefore + 1 });
  abort.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  expect(bodyBudgetStats()).toMatchObject({ transferWaiters: 0, transferOrgs: orgsBefore });
  held[0]();
  expect(bodyBudgetStats().activeTransfers).toBe(BODY_BUDGET_MAX_ACTIVE_TRANSFERS - 1);   // nobody phantom-granted
  for (const release of held) release();
  expectIdle();
});

test('a signal already aborted is refused before it counts anywhere', async () => {
  const abort = new AbortController(); abort.abort();
  await expect(acquireBodyTransfer('x', 500, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  await expect(acquireBodyBudget(10, 500, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expectIdle();
  expect(bodyBudgetStats().transfersAdmitted).toBe(0);
});

test('aborting after a grant or after a timeout changes nothing', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const lateAbort = new AbortController();
  const timedOut = acquireBodyTransfer('slow', 30, lateAbort.signal);
  await expect(timedOut).rejects.toMatchObject({ reason: 'timeout' });
  lateAbort.abort();
  const grantedAbort = new AbortController();
  const granted = acquireBodyTransfer('lucky', 1_000, grantedAbort.signal);
  held[0]();
  const release = await granted;
  grantedAbort.abort();                    // the caller owns a resolved slot; abort does not free it
  expect(bodyBudgetStats().activeTransfers).toBe(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  release();
  for (const r of held) r();
  expectIdle();
});

test('a timed-out transfer waiter leaves no org bookkeeping behind', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const t0 = Date.now();
  await expect(acquireBodyTransfer('patient', 50)).rejects.toMatchObject({ reason: 'timeout' });
  expect(Date.now() - t0).toBeGreaterThanOrEqual(40);
  expect(bodyBudgetStats().perOrg.some((o) => o.orgId === 'patient')).toBe(false);
  for (const r of held) r();
  expectIdle();
});

test('a zero, negative or NaN wait refuses at once and never parks behind the queue', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  for (const wait of [0, -1, Number.NaN]) {
    await expect(acquireBodyTransfer('now', wait)).rejects.toMatchObject({ reason: 'no-wait' });
  }
  expect(bodyBudgetStats().transferWaiters).toBe(0);
  for (const r of held) r();
  expectIdle();
});

test('a wait longer than a timer can hold is still a wait, not an instant timeout', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const p = acquireBodyTransfer('forever', Number.POSITIVE_INFINITY);
  await Bun.sleep(30);
  expect(bodyBudgetStats().transferWaiters).toBe(1);
  held[0]();
  (await p)();
  for (const r of held) r();
  expectIdle();
});

test('the transfer queue is bounded', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const queued = [];
  for (let i = 0; i < BODY_BUDGET_MAX_WAITERS; i++) {
    const p = acquireBodyTransfer(`q-${Math.floor(i / BODY_BUDGET_MAX_TRANSFERS_PER_ORG)}`, 10_000);
    p.catch(() => {});
    queued.push(p);
  }
  await expect(acquireBodyTransfer('one-more', 10_000)).rejects.toMatchObject({ reason: 'queue-full' });
  expect(bodyBudgetStats().peakTransferWaiters).toBe(BODY_BUDGET_MAX_WAITERS);
  _resetBodyBudgetForTests();
  await Promise.allSettled(queued);
  for (const r of held) r();             // stale releases after a reset are inert
  expectIdle();
});

test('transfer envelopes and body bytes share one ceiling in both directions', async () => {
  const slots = Math.floor(BODY_BUDGET_BYTES / BODY_BUDGET_TRANSFER_ENVELOPE_BYTES);
  const body = await acquireBodyBudget(BODY_BUDGET_BYTES - BODY_BUDGET_TRANSFER_ENVELOPE_BYTES);
  const one = await acquireBodyTransfer('a', 0);
  // No room left for a second envelope: it waits for bytes, not for a slot.
  const second = acquireBodyTransfer('b', 1_000);
  await Bun.sleep(10);
  expect(bodyBudgetStats().transferWaiters).toBe(1);
  body.settle(0);                           // a shrink wakes the transfer queue too
  const two = await second;
  expect(bodyBudgetStats().totalReservedBytes).toBe(2 * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES);
  // ...and a byte waiter is woken by a transfer's release.
  const bytes = acquireBodyBudget(BODY_BUDGET_BYTES - BODY_BUDGET_TRANSFER_ENVELOPE_BYTES, 1_000);
  await Bun.sleep(10);
  expect(bodyBudgetStats().waiters).toBe(1);
  two();
  const lease = await bytes;
  expect(bodyBudgetStats().totalReservedBytes).toBeLessThanOrEqual(BODY_BUDGET_BYTES);
  expect(slots).toBeGreaterThanOrEqual(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  lease(); body(); one();
  expectIdle();
});

test('settle cannot grow a lease into space reserved by transfer envelopes', async () => {
  const held = await fillTransfers(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  const free = BODY_BUDGET_BYTES - BODY_BUDGET_MAX_ACTIVE_TRANSFERS * BODY_BUDGET_TRANSFER_ENVELOPE_BYTES;
  const lease = await acquireBodyBudget(1);
  expect(() => lease.settle(free + 1)).toThrow(BodyBudgetExhausted);
  expect(bodyBudgetStats().inUseBytes).toBe(0);
  for (const r of held) r();
  expectIdle();
});

test('many transfers over many orgs settle back to zero with no leftover org entries', async () => {
  const total = BODY_BUDGET_MAX_ACTIVE_TRANSFERS * 2;
  const pending = Array.from({ length: total }, (_, i) => acquireBodyTransfer(`org-${i % 37}`, 2_000));
  pending.forEach((p) => p.catch(() => {}));
  expect(bodyBudgetStats().activeTransfers).toBe(BODY_BUDGET_MAX_ACTIVE_TRANSFERS);
  // Release every admitted slot twice, in arrival order, as the queue admits the rest.
  const results = await Promise.allSettled(pending.map((p) => p.then((release) => { release(); release(); })));
  expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
  expectIdle();
  const s = bodyBudgetStats();
  expect([s.transfersAdmitted, s.transfersRefused]).toEqual([total, 0]);
});

test('perOrg reports the five busiest orgs, busiest first', async () => {
  const held: Array<() => void> = [];
  for (let org = 0; org < 7; org++) for (let n = 0; n <= org; n++) held.push(await acquireBodyTransfer(`o${org}`));
  expect(bodyBudgetStats().perOrg.map((o) => [o.orgId, o.active])).toEqual([['o6', 7], ['o5', 6], ['o4', 5], ['o3', 4], ['o2', 3]]);
  expect(bodyBudgetStats().transferOrgs).toBe(7);
  held.forEach((r) => r());
  expectIdle();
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
