// Guards the pluggable-runtime foundation (2026-06-03, see docs/runtimes.md).
// These lock the invariants that keep adding a backend ADDITIVE: every runtime
// fully declares its contract, the seams resolve to microVM-everywhere today,
// and nothing non-microVM is accidentally wired (BACKENDS empty / wasm planned).
import { test, expect } from 'bun:test';
import {
  RUNTIMES, DEFAULT_RUNTIME, DEFAULT_RUNNER_KINDS,
  knownRuntime, runtimeAvailable, runnerKindForRuntime, runtimeCapabilities,
  hostRunnerKinds, hostSupportsRuntime,
} from './runtimes';
import { BACKENDS } from './backends';

test('default runtime is microvm, available, and flagged default', () => {
  expect(DEFAULT_RUNTIME).toBe('microvm');
  expect(runtimeAvailable('microvm')).toBe(true);
  expect(RUNTIMES.microvm.isDefault).toBe(true);
});

test('every registered runtime fully declares its contract', () => {
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(def.key, `${key}.key`).toBe(key);
    expect(['available', 'planned', 'experimental']).toContain(def.status);
    expect(def.runnerKind, `${key}.runnerKind`).toBeTruthy();
    expect(def.isolation, `${key}.isolation`).toBeTruthy();
    expect(def.resources, `${key}.resources`).toBeTruthy();
    expect(typeof def.capabilities?.exec, `${key}.capabilities`).toBe('boolean');
    expect(Array.isArray(def.resources.billed)).toBe(true);
  }
});

test('exactly one default runtime', () => {
  expect(Object.values(RUNTIMES).filter((d) => d.isDefault).length).toBe(1);
});

test('wasm is registered but PLANNED (create gates 501, never boots as microVM)', () => {
  expect(knownRuntime('wasm')).toBe(true);
  expect(runtimeAvailable('wasm')).toBe(false);
  expect(RUNTIMES.wasm.runnerKind).not.toBe('microvm'); // different runner → won't land on a microVM host
});

test('host capability seam resolves to microVM-everywhere today', () => {
  const plainHost = { metadata: null };
  expect(DEFAULT_RUNNER_KINDS).toEqual(['microvm']);
  expect(hostRunnerKinds(plainHost)).toEqual(['microvm']);
  expect(hostSupportsRuntime(plainHost, 'microvm')).toBe(true);   // every host runs microVMs
  expect(hostSupportsRuntime(plainHost, 'wasm')).toBe(false);     // until a wasm runner advertises
  expect(hostSupportsRuntime(plainHost, 'nonsense')).toBe(false); // unknown runtime → no runner
});

test('a host advertising a wasm runner would support wasm (seam is real, just unused)', () => {
  const wasmHost = { metadata: { runnerKinds: ['microvm', 'wasm'] } };
  expect(hostSupportsRuntime(wasmHost, 'wasm')).toBe(true);
  expect(hostSupportsRuntime(wasmHost, 'microvm')).toBe(true);
});

test('runnerKindForRuntime / runtimeCapabilities lookups', () => {
  expect(runnerKindForRuntime('microvm')).toBe('microvm');
  expect(runnerKindForRuntime('wasm')).toBe('wasm');
  expect(runnerKindForRuntime('nope')).toBeUndefined();
  expect(runtimeCapabilities('microvm')?.snapshot).toBe(true);
});

// Was: "BACKENDS is empty". It stopped being empty on 2026-08-28 when the cell
// backend landed, and the property that actually mattered was never the count —
// it was that nothing half-wired exists. That is now backends.test.ts, which
// holds each registered backend to its runtime's declared capabilities.
//
// What stays HERE is the asymmetry: microVM must not be registered, because
// registering it would mean routing the whole spawn path through the backend
// interface, which is the overhaul this foundation exists to avoid.
test('the microVM path stays implicit — registering it would be the overhaul this avoids', () => {
  expect(BACKENDS.microvm).toBeUndefined();
  expect(runtimeAvailable('microvm')).toBe(true); // …and it is still the one that boots
});

test('registration and bootability are separate switches', () => {
  // They were flipped at different times on purpose — the capability gate was
  // useful for weeks before the boot path was. Conflating them is how a
  // half-built runtime ships, so the registry keeps them apart even now that
  // both are on for cell.
  expect(BACKENDS.cell).toBeTruthy();
  expect(RUNTIMES.cell.status).toBe('available');
  // …and the one that is registered-but-not-bootable still behaves that way.
  expect(BACKENDS.wasm).toBeUndefined();
  expect(runtimeAvailable('wasm')).toBe(false);
});

// ── durable cells (celld) ───────────────────────────────────────────────────
// Registered 2026-08-27 after a measured spike against celld v0.3.0. These lock
// the two things that make the entry meaningful rather than decorative: it is
// gated exactly like wasm, and its capability shape is the OPPOSITE of wasm's
// because durability is the product.

// Flipped to 'available' on 2026-08-28, once three things were true together:
// the host gateway that scopes a cell's storage existed, the agent advertised
// the isolate runner only when it could actually run one, and the create path
// refused a template that does not run celld. Any one of those missing makes
// 'available' a promise the platform cannot keep.
test('cell is BOOTABLE, and still lands on no host that has not said it can run one', () => {
  expect(knownRuntime('cell')).toBe(true);
  expect(runtimeAvailable('cell')).toBe(true);
  // The runner kind is what keeps it off a host that never advertised it — the
  // status flip does not weaken that, and this is the assertion that says so.
  expect(RUNTIMES.cell.runnerKind).not.toBe('microvm');
  expect(hostSupportsRuntime({ metadata: null }, 'cell')).toBe(false);
  expect(hostSupportsRuntime({ metadata: { runnerKinds: ['microvm'] } }, 'cell')).toBe(false);
});

test('a cell is DURABLE — the whole reason it is not the wasm entry', () => {
  const cell = RUNTIMES.cell, wasm = RUNTIMES.wasm;
  expect(cell.resources.hasPersistentDisk, 'a cell keeps its SQLite across stop').toBe(true);
  expect(wasm.resources.hasPersistentDisk, 'the wasm entry is ephemeral').toBe(false);
  expect(cell.capabilities.pauseResume, 'hibernate/wake is the fast path').toBe(true);
  expect(wasm.capabilities.pauseResume).toBe(false);
  // If these ever converge, one of the two entries has lost its meaning.
  expect(cell.resources.hasPersistentDisk).not.toBe(wasm.resources.hasPersistentDisk);
});

test('a cell declares no shell and no second snapshot mechanism', () => {
  const caps = RUNTIMES.cell.capabilities;
  expect(caps.exec, 'a cell is not a shell').toBe(false);
  expect(caps.pty).toBe(false);
  expect(caps.files, 'storage is a SQLite handle, not a filesystem').toBe(false);
  expect(caps.snapshot, 'LTX replication already is the continuous snapshot').toBe(false);
  expect(caps.gpu).toBe(false);
  expect(caps.volumes).toBe(false);
});

test('a cell is metered as an isolate, not as a microVM', () => {
  const r = RUNTIMES.cell.resources;
  expect(r.cpuUnit).toBe('cpu-ms');
  expect(r.billed).toContain('requests');
  expect(RUNTIMES.microvm.resources.cpuUnit).toBe('vcpu');
  expect(RUNTIMES.microvm.resources.billed).not.toContain('requests');
});

test('a cell lands on no host until an isolate runner advertises itself', () => {
  expect(hostSupportsRuntime({ metadata: null }, 'cell')).toBe(false);
  expect(hostSupportsRuntime({ metadata: { runnerKinds: ['microvm'] } }, 'cell')).toBe(false);
  expect(hostSupportsRuntime({ metadata: { runnerKinds: ['microvm', 'isolate'] } }, 'cell')).toBe(true);
  expect(runnerKindForRuntime('cell')).toBe('isolate');
});

test('v8-isolate is weaker than the microVM boundary — never the default', () => {
  expect(RUNTIMES.cell.isolation).toBe('v8-isolate');
  expect(RUNTIMES.cell.isDefault).toBeUndefined();
  expect(RUNTIMES.microvm.isolation).toBe('kvm-microvm');
});
