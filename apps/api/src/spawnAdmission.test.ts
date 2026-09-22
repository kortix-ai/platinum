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
  spawnAdmissionCap, spawnAdmissionCounters, withSpawnSlot, SpawnBusyError,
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
