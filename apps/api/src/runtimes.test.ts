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

test('STRUCTURE ONLY: no backend is wired (BACKENDS empty) — guards against half-baked dispatch', () => {
  expect(Object.keys(BACKENDS).length).toBe(0);
});
