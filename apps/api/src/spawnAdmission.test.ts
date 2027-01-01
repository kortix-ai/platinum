// The properties the spawn cap has to hold no matter how it is configured.
//
// The cap's whole job is to be STRICTLY BELOW the request pool. A cap that can
// be raised to or past the pool is not a cap — it is a setting that reintroduces
// the starvation it exists to prevent, and it would do so silently, because
// nothing downstream can tell "the pool is full of spawns" from "the pool is
// full". So the ceiling is derived and the operator knob can only lower it.

import { expect, test, beforeEach, afterEach } from 'bun:test';
import { requestPoolMax } from './db/poolSize';
import {
  spawnAdmissionCap, spawnAdmissionCounters, withSpawnSlot, SpawnBusyError, spawnWaiterCap, spawnWaitGraceMs,
  __resetSpawnAdmissionForTest,
} from './spawnAdmission';

const ENV = process.env.PT_SPAWN_TX_MAX;
beforeEach(() => { __resetSpawnAdmissionForTest(); delete process.env.PT_SPAWN_TX_MAX; });
afterEach(() => { if (ENV === undefined) delete process.env.PT_SPAWN_TX_MAX; else process.env.PT_SPAWN_TX_MAX = ENV; });

test('the cap is strictly below the request pool', () => {
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
  expect(spawnAdmissionCap()).toBeGreaterThanOrEqual(1);
});

test('the operator knob can lower the cap but never raise it past the pool', () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  expect(spawnAdmissionCap()).toBe(1);
  // The number an operator reaches for during an incident is "more", and more is
  // exactly what must not be granted here.
  process.env.PT_SPAWN_TX_MAX = String(requestPoolMax() * 10);
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
});

test('the knob is read per call, not cached at module load', () => {
  const before = spawnAdmissionCap();
  process.env.PT_SPAWN_TX_MAX = '1';
  expect(spawnAdmissionCap()).toBe(1);
  delete process.env.PT_SPAWN_TX_MAX;
  expect(spawnAdmissionCap()).toBe(before);
});

test('a garbage value falls back to the derived ceiling rather than to no cap', () => {
  process.env.PT_SPAWN_TX_MAX = 'banana';
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
  process.env.PT_SPAWN_TX_MAX = '-3';
  expect(spawnAdmissionCap()).toBeLessThan(requestPoolMax());
});

test('concurrency never exceeds the cap, and the excess is refused rather than parked', async () => {
  process.env.PT_SPAWN_TX_MAX = '2';
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const inside: Promise<unknown>[] = [];
  for (let i = 0; i < 2; i++) inside.push(withSpawnSlot(async () => { await held; }));
  // Let the two admitted slots take hold before measuring.
  await Bun.sleep(5);
  expect(spawnAdmissionCounters().inFlight).toBe(2);

  // A third waits its grace and is then refused with a readable error, not
  // silently, and not for ever.
  const t0 = Date.now();
  const third = withSpawnSlot(async () => 'admitted').catch((e) => e);
  const outcome = await third;
  const waitedMs = Date.now() - t0;
  expect(outcome).toBeInstanceOf(SpawnBusyError);
  expect((outcome as SpawnBusyError).code).toBe('spawn_busy');
  // It WAITED first — an instant refusal is the amplifier this whole change is
  // about — but it did not wait for ever.
  expect(waitedMs).toBeGreaterThanOrEqual(300);
  expect(waitedMs).toBeLessThan(5_000);
  expect(spawnAdmissionCounters().peak).toBeLessThanOrEqual(2);

  release();
  await Promise.all(inside);
  expect(spawnAdmissionCounters().inFlight).toBe(0);
});

test('a throwing body returns its slot', async () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  await withSpawnSlot(async () => { throw new Error('boom'); }).catch(() => {});
  expect(spawnAdmissionCounters().inFlight).toBe(0);
  // A leaked slot ratchets the cap to zero and sheds every later spawn for ever,
  // which reads exactly like a capacity outage.
  await expect(withSpawnSlot(async () => 'ok')).resolves.toBe('ok');
});

test('cap 0 disables the gate outright', async () => {
  process.env.PT_SPAWN_TX_MAX = '0';
  expect(spawnAdmissionCap()).toBe(0);
  const results = await Promise.all(
    Array.from({ length: 32 }, () => withSpawnSlot(async () => { await Bun.sleep(1); return 'ok'; })),
  );
  expect(results.every((r) => r === 'ok')).toBe(true);
  expect(spawnAdmissionCounters().shed).toBe(0);
});

// A benchmark client's daily benchmark: 100 creates at once from one runner, against one
// control plane. The cap here is whatever the test's request pool allows
// (PT_SPAWN_TX_MAX is clamped below it; 6 slots on the default pool of 8, 22 on
// prod's 24). With ~50 ms bodies even 6 slots drain 100 creates in under a
// second: inside the burst grace (2 s), past the default one (750 ms).
const burst100 = (burst: boolean) => Promise.all(Array.from({ length: 100 }, () =>
  withSpawnSlot(async () => { await Bun.sleep(50); return 'admitted'; }, { burst }).catch((e) => e)));

test('by default (no org setting) a 100-create burst still sheds its tail, as before', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '22';
  const outcomes = await burst100(false);
  expect(outcomes.filter((o) => o instanceof SpawnBusyError).length).toBeGreaterThan(0);
  expect(spawnAdmissionCounters().inFlight).toBe(0);
}, 20_000);

test('with burst room (spawnBurstQueue) the same burst is admitted whole', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '22';
  const outcomes = await burst100(true);
  expect(outcomes.filter((o) => o instanceof SpawnBusyError).length).toBe(0);
  expect(spawnAdmissionCounters().peak).toBeLessThanOrEqual(spawnAdmissionCap());
  expect(spawnAdmissionCounters().inFlight).toBe(0);
}, 20_000);

test('the waiter bound and the grace: defaults as before, burst room, per-call knobs, bounded', () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  expect(spawnWaiterCap()).toBe(64);
  expect(spawnWaitGraceMs()).toBe(750);
  expect(spawnWaiterCap(true)).toBe(256);
  expect(spawnWaitGraceMs(true)).toBe(2_000);
  process.env.PT_SPAWN_TX_WAITERS = '10';
  process.env.PT_SPAWN_TX_GRACE_MS = '400';
  expect(spawnWaiterCap()).toBe(10);
  expect(spawnWaiterCap(true)).toBe(10);
  expect(spawnWaitGraceMs(true)).toBe(400);
  process.env.PT_SPAWN_TX_GRACE_MS = '999999';
  expect(spawnWaitGraceMs()).toBe(10_000);           // capped: a typo cannot park spawns for ever
  process.env.PT_SPAWN_TX_WAITERS = 'garbage';
  process.env.PT_SPAWN_TX_GRACE_MS = '-5';
  expect(spawnWaiterCap()).toBe(64);
  expect(spawnWaitGraceMs()).toBe(750);
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
});

test('with no waiter room the excess is refused at once', async () => {
  process.env.PT_SPAWN_TX_MAX = '1';
  process.env.PT_SPAWN_TX_WAITERS = '0';
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const inside = withSpawnSlot(async () => { await held; });
  await Bun.sleep(5);
  const t0 = Date.now();
  const refused = await withSpawnSlot(async () => 'admitted').catch((e) => e);
  expect(refused).toBeInstanceOf(SpawnBusyError);
  expect(Date.now() - t0).toBeLessThan(100);
  release();
  await inside;
  delete process.env.PT_SPAWN_TX_WAITERS;
});

// The burst class waits in its own queue. Review of #4066: with one shared
// queue, an org with spawnBurstQueue that parked 100 waiters made every
// default-class spawn a SpawnBusyError at once (the 64 room counted the burst
// org's waiters), and a default waiter queued behind them timed out at 750 ms.
const holdSlot = () => {
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  return { inside: withSpawnSlot(async () => { await held; }), release };
};

test('a burst org parking 100 waiters leaves the default class its own 64 room', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '2';
  const slot = holdSlot(), slot2 = holdSlot();
  await Bun.sleep(5);
  const burst = Array.from({ length: 100 }, () => withSpawnSlot(async () => 'admitted', { burst: true }).catch((e) => e));
  const settled: unknown[] = [];
  const queued = Array.from({ length: 64 }, () => withSpawnSlot(async () => 'admitted').catch((e) => e)
    .then((o) => { settled.push(o); return o; }));
  await Bun.sleep(5);
  expect(settled).toEqual([]);                       // all 64 wait, as on main
  const t0 = Date.now();
  const sixtyFifth = await withSpawnSlot(async () => 'admitted').catch((e) => e);
  expect(sixtyFifth).toBeInstanceOf(SpawnBusyError); // main's 64 room, counted over the default class only
  expect(Date.now() - t0).toBeLessThan(100);
  expect(spawnAdmissionCounters().waiting).toBe(164);
  slot.release(); slot2.release();
  await slot.inside; await slot2.inside;
  expect((await Promise.all(queued)).every((o) => o === 'admitted')).toBe(true);
  expect((await Promise.all(burst)).every((o) => o === 'admitted')).toBe(true);
  expect(spawnAdmissionCounters().inFlight).toBe(0);
});

test('a default-class waiter is served before burst waiters queued ahead of it; the burst class still drains', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '2';
  const order: string[] = [];
  const slot = holdSlot(), slot2 = holdSlot();
  await Bun.sleep(5);
  // 50 burst waiters (inside main's 64 room, so the default waiter is queued,
  // not shed) of 20 ms each: ~1 s of work, past the default 750 ms grace and
  // inside the burst class's 2 s.
  const burst = Array.from({ length: 50 }, (_, i) => withSpawnSlot(async () => {
    order.push(`burst${i}`); await Bun.sleep(20); return 'admitted';
  }, { burst: true }).catch((e) => e));
  const dflt = withSpawnSlot(async () => { order.push('default'); return 'admitted'; }).catch((e) => e);
  await Bun.sleep(20);
  slot.release();
  // Behind the 50 it would time out at 750 ms; first in line it runs at once.
  expect(await dflt).toBe('admitted');
  expect(order[0]).toBe('default');
  // The burst org is not starved: every one of its waiters runs, in order.
  const outcomes = await Promise.all(burst);
  expect(outcomes.every((o) => o === 'admitted')).toBe(true);
  expect(order.slice(1)).toEqual(Array.from({ length: 50 }, (_, i) => `burst${i}`));
  expect(spawnAdmissionCounters().peak).toBeLessThanOrEqual(2);   // total in flight still capped
  slot2.release();
  await slot.inside; await slot2.inside;
  expect(spawnAdmissionCounters().inFlight).toBe(0);
}, 10_000);

test("a burst waiter's timeout frees its room at once", async () => {
  process.env.PT_SPAWN_TX_MAX = '2';
  process.env.PT_SPAWN_TX_WAITERS = '2';
  process.env.PT_SPAWN_TX_GRACE_MS = '30';
  const slot = holdSlot(), slot2 = holdSlot();
  await Bun.sleep(5);
  const first = await Promise.all([0, 1].map(() => withSpawnSlot(async () => 'admitted', { burst: true }).catch((e) => e)));
  expect(first.every((o) => o instanceof SpawnBusyError)).toBe(true);
  expect(spawnAdmissionCounters().waiting).toBe(0);
  const again = withSpawnSlot(async () => 'admitted', { burst: true }).catch((e) => e);
  slot.release();
  expect(await again).toBe('admitted');
  slot2.release();
  await slot.inside; await slot2.inside;
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
});

// One slot is never the burst class's. Without that reserve, burst spawns that
// arrived first filled every slot, and a default-class spawn arriving next queued
// behind their transactions where main (which sheds them at 750 ms) admitted it.
test('burst spawns hold at most cap - 1 slots, so a default spawn arriving after them is admitted at once', async () => {
  process.env.PT_SPAWN_TX_MAX = '2';
  const gates: Array<() => void> = [];
  const held = () => new Promise<void>((r) => gates.push(r));
  const b1 = withSpawnSlot(held, { burst: true });
  const b2 = withSpawnSlot(held, { burst: true });          // must wait: the second slot is not the burst class's
  await Promise.resolve();
  expect(spawnAdmissionCounters().inFlight).toBe(1);
  let defaultRan = false;
  const d = withSpawnSlot(async () => { defaultRan = true; });
  await d;
  expect(defaultRan).toBe(true);                             // admitted at once, not queued behind b2
  gates.shift()!();                                          // b1 finishes: its burst slot goes to b2
  await b1;
  await new Promise((r) => setTimeout(r, 0));
  expect(gates.length).toBe(1);                              // b2 now runs
  gates.shift()!();
  await b2;
  expect(spawnAdmissionCounters().inFlight).toBe(0);
});

test('with a cap below 2 the burst setting does nothing: a burst caller waits like the default class', async () => {
  delete process.env.PT_SPAWN_TX_WAITERS;
  delete process.env.PT_SPAWN_TX_GRACE_MS;
  process.env.PT_SPAWN_TX_MAX = '1';
  let release!: () => void;
  const first = withSpawnSlot(() => new Promise<void>((r) => { release = r; }));
  const t0 = Date.now();
  await expect(withSpawnSlot(async () => {}, { burst: true })).rejects.toBeInstanceOf(SpawnBusyError);
  const waitedMs = Date.now() - t0;
  expect(waitedMs).toBeGreaterThanOrEqual(spawnWaitGraceMs(false) - 20);  // the default grace...
  expect(waitedMs).toBeLessThan(spawnWaitGraceMs(true));                  // ...not the burst one
  release(); await first;
  expect(spawnAdmissionCounters().inFlight).toBe(0);
});
