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

// COVERAGE THAT LEFT WITH THE CELL RUNTIME. The cases removed here asserted on
// the cell runtime or its backend, neither of which this release ships. They are
// inapplicable rather than weakened, and are recoverable verbatim from the commit
// that removed them, and from main.
