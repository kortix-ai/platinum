// The `cell` backend — the first entry in BACKENDS, and the first thing that
// makes the runtime registry do work rather than describe it.
//
// A cell runner is a celld node: a set of named V8 isolates, each with a private
// SQLite database continuously replicated to object storage. It EXECUTES as a
// microVM — the hypervisor stays the tenant boundary, because celld's own docs
// say it is "not safe for hostile multi-tenant use" — so its lifecycle maps onto
// the same four host commands a microVM already uses. That mapping is the
// backend's first job and it is deliberately not a new set of host ops: a second
// spawn path would be a second place for every lesson in main.go to be relearned.
//
// Its second job is the one that changes behaviour today: REFUSING. A cell
// declares exec/pty/files/snapshot false, and until something refuses on its
// behalf, /exec on a cell would issue a vsock call into a guest that runs no
// invm-agent — a hang, or a confusing timeout, in place of an answer. Every
// capability the runtime does not advertise throws NotSupportedError here, and
// backends.test.ts proves the two agree, so a backend cannot quietly claim more
// than its runtime declares.
import { enqueueHostCommand } from '../hostCommandPolicy';
import { RUNTIMES } from '../runtimes';
import {
  NotSupportedError,
  type GuestChannel,
  type ProvisionSpec,
  type SandboxBackend,
  type SandboxRef,
} from '../backends';

const RUNTIME = 'cell';

function hostOf(ref: SandboxRef): string {
  if (!ref.hostId) {
    // Placement is the scheduler's job and it has already run by the time a
    // backend is called. A ref with no host means the caller skipped it.
    throw new Error(`cell backend: sandbox ${ref.id} has no host — placement must run first`);
  }
  return ref.hostId;
}

// A cell has no shell, no filesystem and no terminal, so its guest channel
// answers only the one question that is meaningful for a celld node: is it
// alive. Everything else refuses rather than issuing a vsock call into a guest
// that runs no agent.
const guest: GuestChannel = {
  async exec(): Promise<never> { throw new NotSupportedError(RUNTIME, 'exec'); },
  async readFile(): Promise<never> { throw new NotSupportedError(RUNTIME, 'files.read'); },
  async writeFile(): Promise<never> { throw new NotSupportedError(RUNTIME, 'files.write'); },
  async ping(ref: SandboxRef, timeoutMs?: number): Promise<boolean> {
    // Deferred import: invmAgent pulls the vsock client and its config, and a
    // backend definition must stay importable by the registry tests without it.
    const { pingInvm } = await import('../invmAgent');
    // pingInvm distinguishes 'guest-dead' from 'host-unreachable'; the channel
    // contract is a boolean, and only 'alive' is alive. Collapsing the other two
    // to false is right HERE and would be wrong upstream — the caller that needs
    // the distinction (the phantom reaper) calls pingInvm directly.
    return (await pingInvm(ref.id, timeoutMs)) === 'alive';
  },
};

export const cellBackend: SandboxBackend = {
  runtime: RUNTIME,
  // Read from the registry rather than restated. A second copy is how a backend
  // starts claiming a capability its runtime does not advertise, which the API
  // gates on — the two must be the same object, not two lists that agree today.
  capabilities: RUNTIMES[RUNTIME].capabilities,

  async provision(ref: SandboxRef, spec: ProvisionSpec): Promise<void> {
    // Same op a microVM uses, plus the two fields the host needs to mint this
    // sandbox's storage identity (hosts/host-agent/cmd/host-agent/
    // cell_s3_gateway.go). orgId comes from the REF — the sandbox row — never
    // from the spec, so nothing a caller supplies can move the prefix.
    await enqueueHostCommand({
      hostId: hostOf(ref),
      sandboxId: ref.id,
      op: 'sandbox.create',
      payload: {
        sandboxId: ref.id,
        cpu: spec.cpu,
        ramMb: spec.ramMb,
        diskGb: spec.diskGb,
        gpus: spec.gpus ?? 0,
        vsockCid: ref.vsockCid,
        kernelPath: spec.kernelPath ?? undefined,
        rootfsPath: spec.rootfsPath ?? undefined,
        templateId: spec.templateId ?? undefined,
        envVars: spec.env ?? {},
        volumes: spec.volumes ?? [],
        runtime: RUNTIME,
        orgId: ref.orgId,
        worker: ref.worker ?? undefined,
      },
    });
  },

  async start(ref: SandboxRef): Promise<void> {
    await enqueueHostCommand({
      hostId: hostOf(ref),
      sandboxId: ref.id,
      op: 'sandbox.start',
      payload: { sandboxId: ref.id, runtime: RUNTIME, orgId: ref.orgId, worker: ref.worker ?? undefined },
    });
  },

  async stop(ref: SandboxRef): Promise<void> {
    // pauseResume is TRUE for a cell, but a cell's stop is DISK-ONLY on the
    // host (pause.go: "state is in the bucket and the Worker version is read
    // at boot; memory snap skipped") — so /start is a cold boot, not a
    // resume. Measured on dev 2026-09-05 from the host agent's own
    // timestamps: command received +0.15 s, VM started +0.20 s, guest kernel
    // + in-VM agent up +1.45 s, API says running +1.5 s, celld listening
    // ≈ +2.9 s. The "69.8 ms hibernate → wake" figure that used to sit here is
    // celld's Durable Object hibernation INSIDE a running node, a different
    // thing. Stopping still keeps everything that matters: the node's state is
    // in the bucket.
    await enqueueHostCommand({
      hostId: hostOf(ref),
      sandboxId: ref.id,
      op: 'sandbox.stop',
      payload: { sandboxId: ref.id },
    });
  },

  async destroy(ref: SandboxRef): Promise<void> {
    await enqueueHostCommand({
      hostId: hostOf(ref),
      sandboxId: ref.id,
      op: 'sandbox.delete',
      payload: { sandboxId: ref.id, vsockCid: ref.vsockCid },
      // Named justification, required by the compiler for this op, and its own
      // key rather than the route's: destruction.ts pins each reason to ONE
      // file, and a shared key would make that mapping a lie the moment either
      // side moved. See DESTROY_SITES['cell-backend-destroy'].
      destroys: 'cell-backend-destroy',
    });
  },

  // snapshot and resize are ABSENT, not stubs that throw. The interface makes
  // them optional precisely so a backend can decline by not having them, and an
  // absent method is the only form of "no" a caller cannot accidentally await.
  //
  // snapshot: LTX replication already IS a continuous snapshot; a VM-level one
  // would be a stale duplicate of state the bucket already holds.
  // resize:   a cell's unit is cpu-ms, not vCPU — there is nothing to resize.

  guest,
};
