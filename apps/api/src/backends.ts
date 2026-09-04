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

// Backend registry. EMPTY ON PURPOSE: microVM is realized implicitly by the
// host-command + invm-agent paths today, and nothing dispatches through this
// map yet. Registering a backend here (keyed by runtime) is the step that turns
// a 'planned' runtime into a wired one — alongside flipping its status to
// 'available' in runtimes.ts and having hosts advertise the runner kind.
export const BACKENDS: Partial<Record<string, SandboxBackend>> = {};

export class NotSupportedError extends Error {
  constructor(runtime: string, op: string) {
    super(`runtime '${runtime}' does not support '${op}'`);
    this.name = 'NotSupportedError';
  }
}
