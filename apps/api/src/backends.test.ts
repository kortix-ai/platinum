// The registry has to be honest. A backend that claims a capability its runtime
// does not declare would pass the API's gate and then fail somewhere useless —
// so these tests hold the two definitions to each other rather than checking
// either one alone.
import { test, expect } from 'bun:test';
import { BACKENDS, NotSupportedError, type SandboxRef } from './backends';
import { RUNTIMES } from './runtimes';

const ref: SandboxRef = { id: 'sbx_T', orgId: 'org_1', hostId: 'h1', vsockCid: 100 };

test('every registered backend names a REGISTERED runtime, keyed by it', () => {
  for (const [key, b] of Object.entries(BACKENDS)) {
    expect(b, key).toBeTruthy();
    expect(b!.runtime, `BACKENDS['${key}'].runtime`).toBe(key);
    expect(RUNTIMES[key], `runtime '${key}' is not in the registry`).toBeTruthy();
  }
});

test('a backend cannot claim more than its runtime declares — same object, not two lists', () => {
  for (const [key, b] of Object.entries(BACKENDS)) {
    // Identity, not deep equality: two lists that agree today are how they stop
    // agreeing tomorrow.
    expect(b!.capabilities, key).toBe(RUNTIMES[key].capabilities);
  }
});

test('the microVM path is deliberately NOT registered', () => {
  // It is realized implicitly by the host-command + invm-agent paths. Putting it
  // here would mean refactoring the whole spawn path through this interface,
  // which is the overhaul the foundation exists to avoid.
  expect(BACKENDS.microvm).toBeUndefined();
});

test('cell IS registered, and that asymmetry is the point', () => {
  // A cell is the runtime whose capabilities differ from the microVM
  // assumptions every route is built on, so it is the one that needs something
  // to answer for it.
  expect(BACKENDS.cell).toBeTruthy();
  expect(BACKENDS.cell!.runtime).toBe('cell');
});

test('registration and bootability stayed separate switches', () => {
  // The gate was useful before the boot path was, and they were flipped at
  // different times because of it. Both are on for cell now; `wasm` is the
  // entry that still proves the two are not the same thing.
  expect(RUNTIMES.cell.status).toBe('available');
  expect(BACKENDS.wasm).toBeUndefined();
  expect(RUNTIMES.wasm.status).toBe('planned');
});

test('a declared-false capability REFUSES rather than doing something surprising', async () => {
  const b = BACKENDS.cell!;
  expect(b.capabilities.exec).toBe(false);
  expect(b.capabilities.files).toBe(false);
  for (const [name, call] of [
    ['exec', () => b.guest.exec(ref, ['ls'])],
    ['readFile', () => b.guest.readFile(ref, '/etc/hosts')],
    ['writeFile', () => b.guest.writeFile(ref, '/tmp/x', new Uint8Array())],
  ] as const) {
    let thrown: unknown;
    try { await call(); } catch (e) { thrown = e; }
    expect(thrown, `${name} must refuse`).toBeInstanceOf(NotSupportedError);
    expect(String(thrown)).toContain('cell');
  }
});

test('a declared-false OPTIONAL capability is ABSENT, not a stub that throws', () => {
  // An absent method is the only form of "no" a caller cannot accidentally
  // await. snapshot: LTX replication already is the continuous snapshot.
  // resize: a cell's unit is cpu-ms, so there is nothing to resize.
  const b = BACKENDS.cell!;
  expect(b.capabilities.snapshot).toBe(false);
  expect(b.snapshot).toBeUndefined();
  expect(b.capabilities.resize).toBe(false);
  expect(b.resize).toBeUndefined();
});

test('every optional method present on a backend is one its runtime advertises', () => {
  for (const [key, b] of Object.entries(BACKENDS)) {
    const caps = RUNTIMES[key].capabilities;
    if (b!.snapshot) expect(caps.snapshot, `${key} implements snapshot`).toBe(true);
    if (b!.resize) expect(caps.resize, `${key} implements resize`).toBe(true);
  }
});

test('the four lifecycle methods are always present — they are not optional', () => {
  for (const [key, b] of Object.entries(BACKENDS)) {
    for (const m of ['provision', 'start', 'stop', 'destroy'] as const) {
      expect(typeof b![m], `${key}.${m}`).toBe('function');
    }
    expect(typeof b!.guest.ping, `${key}.guest.ping`).toBe('function');
  }
});

test('a backend refuses to act on a sandbox with no host', async () => {
  // Placement is the scheduler's job and has already run by the time a backend
  // is called. A ref with no host means the caller skipped it, and enqueuing
  // against hostId undefined would write a command nothing ever polls.
  const b = BACKENDS.cell!;
  const homeless: SandboxRef = { id: 'sbx_T', orgId: 'org_1', hostId: null };
  for (const call of [
    () => b.provision(homeless, { runtime: 'cell', cpu: 1, ramMb: 512, diskGb: 1 }),
    () => b.start(homeless),
    () => b.stop(homeless),
    () => b.destroy(homeless),
  ]) {
    let thrown: unknown;
    try { await call(); } catch (e) { thrown = e; }
    expect(String(thrown)).toContain('no host');
  }
});

test('ping is the ONE guest question a cell answers, and only "alive" counts', async () => {
  // The channel contract is a boolean; pingInvm has three states. Collapsing
  // 'guest-dead' and 'host-unreachable' to false is right HERE — the caller that
  // needs the distinction (the phantom reaper) calls pingInvm directly — but it
  // is a collapse, and an untested one until now.
  const { mock } = await import('bun:test');
  for (const [state, want] of [['alive', true], ['guest-dead', false], ['host-unreachable', false]] as const) {
    mock.module('./invmAgent', () => ({ pingInvm: async () => state }));
    // Re-import so the deferred import inside ping() picks up the mock.
    const { BACKENDS: B } = await import('./backends');
    expect(await B.cell!.guest.ping(ref), `pingInvm -> ${state}`).toBe(want);
  }
  mock.restore();
});
