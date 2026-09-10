// Sandbox backend contract — the type-level seam for pluggable runtimes.
//
// A "backend" is the thing that actually executes a sandbox of a given runtime
// (see src/runtimes.ts). This file defines the LIFECYCLE CONTRACT every backend
// must satisfy. It is deliberately TYPES ONLY: there is no dispatch wired up and
// the microVM path is NOT refactored to implement it yet — doing that now would
// be the very overhaul this foundation exists to avoid. The value today is that
// the contract is pinned, so when a second backend (WASM/isolate) lands the
// control plane calls through this interface instead of growing `if microvm`
// branches across the scheduler, lifecycle routes, billing and reconciler.
//
// How the CURRENT microVM path already realizes each method (the implicit
// backend — nothing to change until we make it explicit):
//
//   provision  → enqueueHostCommand 'sandbox.create' (+ warm-claim / restore_clone)
//   start      → enqueueHostCommand 'sandbox.start'   (loadAndResume)
//   stop       → enqueueHostCommand 'sandbox.stop'    (stopVMKeepDisk → stop-snap)
//   snapshot   → enqueueHostCommand 'sandbox.snapshot' / 'sandbox.archive'
//   resize     → enqueueHostCommand 'sandbox.resize_boot' (capability: resize)
//   destroy    → enqueueHostCommand 'sandbox.delete'
//   guest.*    → the invm-agent vsock protocol (exec / files / pty / ping),
//                surfaced today as execInvm / statFile / writeFile / … in
//                src/invmAgent.ts
//
// A backend is run by a RUNNER on a host; hosts advertise which runner kinds
// they can run (runtimes.ts → hostSupportsRuntime). The scheduler stays the
// owner of PLACEMENT (which host); a backend owns EXECUTION (what to do on that
// host once chosen). Keep that split — it's why a new backend doesn't touch the
// scheduler beyond the hostSupportsRuntime filter.

import type { RuntimeCapabilities } from './runtimes';

// The addressable identity a backend operates on — stable across stop/start and
// independent of which host/runner currently executes it (the Rivet split:
// identity ≠ execution context).
export interface SandboxRef {
  id: string;
  orgId: string | null;
  hostId: string | null;
  vsockCid?: number;
  /** A cell's Worker folder under the org prefix; absent = the org root. */
  worker?: string | null;
}

// What to materialize on provision. Units are interpreted per the runtime's
// ResourceModel (vCPU/MiB for microVM; a WASM backend reads the same fields in
// its own units or ignores the ones it doesn't model).
export interface ProvisionSpec {
  runtime: string;
  cpu: number;
  ramMb: number;
  diskGb: number;
  templateId?: string | null;
  kernelPath?: string | null;
  rootfsPath?: string | null;
  env?: Record<string, string>;
  volumes?: Array<{ id: string; backingPath: string; mountPath: string }>;
  gpus?: number;
}

export interface ResizeSpec {
  cpu: number;
  ramMb: number;
  diskGb: number;
}

// The guest control channel — backend-agnostic. microVM fulfils this over
// vsock to the invm-agent; a WASM backend would fulfil it against its kernel's
// virtual FS / process table (cf. Rivet agent-os). Methods a runtime doesn't
// support are gated upstream by RuntimeCapabilities, so a backend only has to
// implement the channels its capabilities advertise.
export interface GuestChannel {
  exec(ref: SandboxRef, argv: string[], timeoutMs?: number): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number; timedOut?: boolean }>;
  ping(ref: SandboxRef, timeoutMs?: number): Promise<boolean>;
  readFile(ref: SandboxRef, path: string): Promise<Uint8Array>;
  writeFile(ref: SandboxRef, path: string, data: Uint8Array, mode?: number): Promise<void>;
  // pty/files/etc. are added as the contract grows; capability-gated.
}

// The lifecycle a backend implements. Every method is capability-aware: the
// caller checks RuntimeCapabilities (e.g. caps.snapshot) before invoking, so a
// backend may throw NotSupported for anything its runtime doesn't advertise.
export interface SandboxBackend {
  readonly runtime: string;            // matches a RUNTIMES key
  readonly capabilities: RuntimeCapabilities;

  provision(ref: SandboxRef, spec: ProvisionSpec): Promise<void>;
  start(ref: SandboxRef): Promise<void>;          // resume from stopped
  stop(ref: SandboxRef): Promise<void>;           // suspend, keep disk
  destroy(ref: SandboxRef): Promise<void>;

  // capability-gated:
  snapshot?(ref: SandboxRef): Promise<{ snapshotId: string }>;
  resize?(ref: SandboxRef, spec: ResizeSpec): Promise<void>;

  guest: GuestChannel;
}

// Backend registry.
//
// microVM is still realized IMPLICITLY by the host-command + invm-agent paths —
// it is deliberately not in this map, because putting it here would mean
// refactoring the whole spawn path through this interface, which is the overhaul
// this foundation exists to avoid.
//
// `cell` IS here, and the asymmetry is the point: a cell is the runtime whose
// capabilities differ from the microVM assumptions the routes are built on, so
// it is the one that needs something to answer for it. See backends/cell.ts.
//
// Registration alone does not make a runtime bootable — RUNTIMES.cell.status is
// still 'planned' and the create path still 501s it. What registration buys
// today is the capability gate (runtimeGate.ts), which refuses /exec, /files,
// /terminal, /snapshot and /resize on a runtime that never claimed them.
export const BACKENDS: Partial<Record<string, SandboxBackend>> = {};

// Populated at the bottom of the module graph to avoid an import cycle:
// backends/cell.ts imports the types above.
export function registerBackend(backend: SandboxBackend): void {
  BACKENDS[backend.runtime] = backend;
}

export class NotSupportedError extends Error {
  constructor(runtime: string, op: string) {
    super(`runtime '${runtime}' does not support '${op}'`);
    this.name = 'NotSupportedError';
  }
}

// Register the built-in backends. At the BOTTOM of this module on purpose:
// backends/cell.ts imports the types declared above, so the registration has to
// come after them or the cycle resolves to undefined at import time.
// The cell backend is not registered: its runtime is not part of this release,
// so there is nothing for it to be dispatched for. BACKENDS stays a registry
// with one fewer entry rather than gaining a backend that can never be reached.

