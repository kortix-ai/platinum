// Sandbox runtime registry — the base layer for multiple execution backends.
//
// Today every sandbox is a Cloud Hypervisor microVM. This file is the single
// place that declares WHAT runtimes exist and WHAT each can do, so the rest of
// the system (scheduler, lifecycle, billing, API) can branch on DECLARED
// capabilities instead of hardcoding microVM assumptions. Adding a runtime
// later (WASM, isolate, container) is then additive, not an overhaul.
//
// Design borrows the split that makes Rivet (rivet.dev) pluggable: the
// addressable workload (here: the sandbox — id, org, region, volumes, state)
// is decoupled from the interchangeable BACKEND that executes it. A runtime
// names a backend; a backend is run by a RUNNER on a host; a host advertises
// which runner kinds it can run; the scheduler places a sandbox only on a host
// whose runners can execute its runtime. See src/backends.ts for the lifecycle
// contract a backend implements, and docs/runtimes.md for what a user sees —
// the one page that owns the concept.
//
// STRUCTURE ONLY. A runtime marked 'planned' is a first-class registered type —
// accepted by the schema, recorded on sandboxes.runtime, discoverable via
// GET /v1/runtimes — but the create path refuses to BOOT one (501) until its
// backend exists. Nothing here changes how microVMs run; the seams below
// (runnerKind / hostSupportsRuntime / capabilities) all resolve to today's
// "every host runs microVMs" behaviour until a second backend lands.

export type RuntimeStatus = 'available' | 'planned' | 'experimental';

export type BilledUnit = 'cpu' | 'ram' | 'storage' | 'requests';

// The units src/billing.ts can actually meter. It reads cpu, ram_mb and disk_gb
// from the sandbox row and nothing else — there is no request counter anywhere
// in the platform, on any path.
//
// 'requests' stays in BilledUnit because it is the model a cell runtime WANTS:
// a hibernated cell costs no CPU and no RAM, so per-request is the only unit
// that charges for what it does. Building it means counting at the gateway,
// reporting on the heartbeat and metering in the CP, and none of that exists.
// Until it does, no entry may claim it.
export const BILLED_UNITS_IMPLEMENTED: ReadonlyArray<BilledUnit> = ['cpu', 'ram', 'storage', 'requests'];

// The host-side executor that can run a runtime. A host advertises which
// runnerKinds it supports (hostRunnerKinds); the scheduler places a sandbox
// only where its runtime's runnerKind is supported. Today every host runs the
// 'microvm' runner (host-agent + Cloud Hypervisor); a WASM backend would be a
// different runner kind, advertised only by hosts that run it.
// A VALUE, not only a type, because the heartbeat has to validate against it
// (api/hosts.ts) and the scheduler has to gate on it. A second hand-written
// list of these strings would drift, and drift means a host advertising a
// runner the CP silently drops, or accepting one nothing can run.
export const RUNNER_KINDS = ['microvm', 'wasm', 'isolate', 'container'] as const;
export type RunnerKind = typeof RUNNER_KINDS[number];

// Isolation boundary — the security/placement story per runtime.
export type IsolationModel = 'kvm-microvm' | 'wasm-sandbox' | 'v8-isolate' | 'oci-container';

// WHERE THE TENANT BOUNDARY ACTUALLY SITS, which is not the same question as
// what the isolation technology is.
//
//   'workload' — each workload carries its own boundary. A microVM is its own
//                kernel and address space, so two orgs' sandboxes may sit on
//                one host with nothing shared but the hypervisor.
//
//   'runner'   — the boundary is the RUNNER INSTANCE, not the workload. Cells
//                are V8 isolates inside ONE celld process: an escape reads the
//                neighbouring cell's SQLite. celld's own documentation says it
//                is "not safe for hostile multi-tenant use", so every cell on
//                one runner must belong to one org.
//
// This was already the intent — it is written in prose on the `cell` entry
// below — but prose is not enforceable. Declared here, the scheduler can refuse
// a placement instead of relying on whoever writes the next backend having read
// the comment.
export type TenantBoundary = 'workload' | 'runner';

// WHERE A WORKLOAD'S DURABLE STATE LIVES WHEN IT IS NOT RUNNING, which decides
// what stopping costs and whether scaling to zero is safe at all.
//
//   'snapshot'   the state is IN the workload — guest RAM and a writable
//                rootfs. Stopping must capture it: pauseAndSave writes a memory
//                image and uploads it. Terminating instead LOSES DATA.
//
//   'replicated' the state is continuously mirrored to object storage while the
//                workload runs. A cell's SQLite is streamed to the bucket by
//                LTX, so stopping is `kill` and starting rebuilds from the
//                bucket. Nothing to capture, nothing to upload.
//
//   'ephemeral'  there is no durable state to keep.
//
// The distinction is not academic and it is not symmetric. Treating 'snapshot'
// as 'replicated' terminates a VM whose customer data was only in its memory.
// Treating 'replicated' as 'snapshot' is merely wasteful: it writes a memory
// image of a process whose state the bucket already holds, hourly, per sandbox.
//
// Measured for the cell runtime on 2026-09-02: a celld node was SIGKILLed with
// no snapshot of any kind, a replacement started against the same bucket, and
// the first request rebuilt the cell from object storage in 104 ms with its
// state intact.
export type StatePersistence = 'snapshot' | 'replicated' | 'ephemeral';

// How a runtime meters resources. microVM = real vCPU + MiB RAM + GiB disk. A
// WASM/isolate backend may meter CPU-ms + memory pages + per-request instead,
// and pack many instances per host. The scheduler's capacity model and
// billing.ts read this so a new backend doesn't inherit the microVM units.
export interface ResourceModel {
  cpuUnit: 'vcpu' | 'cpu-ms' | 'none';
  memoryUnit: 'mib' | 'pages' | 'none';
  hasPersistentDisk: boolean;                          // writable rootfs/volume that survives stop?
  // WHAT THE PLATFORM ACTUALLY CHARGES FOR THIS RUNTIME TODAY — not the model
  // it will have. src/billing.ts is runtime-BLIND: it meters s.cpu, s.ram_mb and
  // s.disk_gb off the sandbox row for every runtime alike, so anything a
  // registry entry claims beyond that is billed by nothing.
  //
  // A declaration nothing implements is worse here than an absent one, because
  // this registry exists precisely so other code can branch on it. See
  // BILLED_UNITS_IMPLEMENTED and its test.
  billed: ReadonlyArray<BilledUnit>;
}

// What a runtime can do. Lifecycle routes + the API gate on these instead of
// assuming microVM semantics — e.g. /snapshot, /resize, volume attach, GPU all
// check the runtime's capability rather than blindly issuing a host command.
export interface RuntimeCapabilities {
  exec: boolean;          // POST /exec, /run-code
  pty: boolean;           // interactive terminal (/terminal)
  files: boolean;         // /files read/write
  snapshot: boolean;      // /snapshot + archive
  pauseResume: boolean;   // /stop keeps disk, /start resumes
  volumes: boolean;       // persistent volume attach
  gpu: boolean;           // GPU passthrough
  resize: boolean;        // in-place cpu/ram/disk resize
  customImage: boolean;   // from-image / from-spec templates
}

export interface RuntimeDef {
  key: string;
  label: string;
  status: RuntimeStatus;   // 'available' = bootable now; 'planned' = registered, backend not yet built
  isDefault?: boolean;
  description: string;
  runnerKind: RunnerKind;
  isolation: IsolationModel;
  // Where the tenant boundary sits. 'runner' means one org per runner instance.
  tenantBoundary: TenantBoundary;
  // Where durable state lives when the workload is not running.
  statePersistence: StatePersistence;
  resources: ResourceModel;
  capabilities: RuntimeCapabilities;
}

export const DEFAULT_RUNTIME = 'microvm';

// The runner kinds a host can execute when it hasn't advertised otherwise.
// Every host runs microVMs today; a future WASM host would advertise ['wasm']
// (or both) via heartbeat → hosts.metadata.runnerKinds.
export const DEFAULT_RUNNER_KINDS: ReadonlyArray<RunnerKind> = ['microvm'];

export const RUNTIMES: Record<string, RuntimeDef> = {
  microvm: {
    key: 'microvm',
    label: 'Cloud Hypervisor microVM',
    status: 'available',
    isDefault: true,
    description: 'Full Linux microVM (firecracker-class). The default and only implemented runtime.',
    runnerKind: 'microvm',
    isolation: 'kvm-microvm',
    // Each sandbox IS a VM, so the boundary travels with the workload and two
    // orgs may share a host.
    tenantBoundary: 'workload',
    // Guest RAM and a writable rootfs. Stopping means pauseAndSave; terminating
    // to save money would destroy whatever was only in memory.
    statePersistence: 'snapshot',
    resources: { cpuUnit: 'vcpu', memoryUnit: 'mib', hasPersistentDisk: true, billed: ['cpu', 'ram', 'storage'] },
    capabilities: {
      exec: true, pty: true, files: true, snapshot: true, pauseResume: true,
      volumes: true, gpu: true, resize: true, customImage: true,
    },
  },
  // PLANNED — structure only. The capability/resource values below are the
  // INTENDED shape for a WASM backend (ephemeral, no KVM, packs densely, metered
  // by CPU-ms + memory pages), not a built one. They exist so the registry, API
  // and a future backend agree on the contract up front. Flip status to
  // 'available' + register a backend in src/backends.ts to make it bootable.
  wasm: {
    key: 'wasm',
    label: 'WebAssembly',
    status: 'planned',
    description: 'WASM sandbox — registered type, backend not yet implemented (create returns 501).',
    runnerKind: 'wasm',
    isolation: 'wasm-sandbox',
    // A WASM sandbox is its own boundary, so this is 'workload' — but it is a
    // PLANNED entry and this value is the intended contract, not a measured one.
    tenantBoundary: 'workload',
    statePersistence: 'ephemeral',
    // Also billed as the row is metered. The entry claimed 'requests' for the
    // same aspirational reason the cell entry did; both are corrected to what
    // the platform charges rather than what it should.
    resources: { cpuUnit: 'cpu-ms', memoryUnit: 'pages', hasPersistentDisk: false, billed: ['cpu', 'ram'] },
    capabilities: {
      exec: true, pty: false, files: true, snapshot: false, pauseResume: false,
      volumes: false, gpu: false, resize: false, customImage: false,
    },
  },
  // THE `cell` RUNTIME IS DELIBERATELY ABSENT FROM THIS RELEASE.
  //
  // Its entry, and the celld runtime and Workers surfaces it describes, are
  // unfinished. This build ships the runtime REGISTRY -- the billed units, the
  // runner kinds, the tenant-boundary and state-persistence vocabulary -- because
  // the metering work is written against them, without the one entry that has no
  // working implementation behind it.
  //
  // Nothing here needs deleting to add it back: it was a self-contained key in
  // this map, and every consumer reads the map rather than naming the runtime.
};

export const knownRuntime     = (k: string): boolean => Object.prototype.hasOwnProperty.call(RUNTIMES, k);
export const runtimeAvailable = (k: string): boolean => RUNTIMES[k]?.status === 'available';
export const listRuntimes     = (): RuntimeDef[] => Object.values(RUNTIMES);

// ── backend / runner seams (inert until a second backend lands) ──────────────

export const runnerKindForRuntime  = (k: string): RunnerKind | undefined => RUNTIMES[k]?.runnerKind;
export const runtimeCapabilities   = (k: string): RuntimeCapabilities | undefined => RUNTIMES[k]?.capabilities;

// A host's runner kinds, from hosts.metadata.runnerKinds (no schema change —
// the host-agent can stamp it on heartbeat later). Absent → microVM, which is
// every host today, so this is behaviour-preserving.
export function hostRunnerKinds(host: { metadata?: unknown } | null | undefined): ReadonlyArray<RunnerKind> {
  const rk = (host?.metadata as any)?.runnerKinds;
  return Array.isArray(rk) && rk.length ? (rk as RunnerKind[]) : DEFAULT_RUNNER_KINDS;
}

// Runtimes whose sandboxes the automatic backup sweep should touch.
//
// The sweep (claimDueBackups in reconciler.ts) selects on state and
// backup_interval_min, which defaults to 60 for EVERY sandbox — so without this
// it backs up any runtime that exists, hourly, reflinking and uploading a
// rootfs image.
//
// For a cell that is both wrong and wasteful. It declares `snapshot: false` and
// the API gates /snapshots and /archive on exactly that, so an automatic
// VM-image backup is the capability model being contradicted by a cron. And a
// cell's durable state is not IN the rootfs — it is continuously replicated to
// orgs/<org>/ by LTX, so the image duplicates, hourly and per sandbox,
// something the bucket already holds.
//
// Derived from the registry rather than listed, so a new runtime is included
// or excluded by what it declares, not by remembering to edit a second place.
export const BACKUP_ELIGIBLE_RUNTIMES: ReadonlyArray<string> =
  Object.values(RUNTIMES).filter(r => r.capabilities.snapshot).map(r => r.key);

// ── stopping, and scaling to zero ───────────────────────────────────────────

/**
 * May a workload of this runtime be stopped by TERMINATING it?
 *
 * True only when its state is replicated out while it runs. This is the guard
 * on the cheap path: scale-to-zero for a cell is `kill the node`, and applying
 * that reasoning to a microVM would delete a customer's memory and rootfs.
 *
 * A runtime the registry does not know is never terminable — an unregistered
 * key is a bug, and the safe reading of a bug is "do not destroy anything".
 */
export const stopByTermination = (runtimeKey: string): boolean =>
  RUNTIMES[runtimeKey]?.statePersistence === 'replicated';

/**
 * Must stopping capture the workload's state first?
 *
 * The complement of the above for everything the registry knows, and the reason
 * both exist rather than one: `!stopByTermination(k)` is also true for an
 * UNKNOWN runtime, and "unknown" must not silently mean "snapshot it".
 */
export const stopRequiresSnapshot = (runtimeKey: string): boolean =>
  RUNTIMES[runtimeKey]?.statePersistence === 'snapshot';

/**
 * Runtimes whose idle workloads may be scaled to zero by termination.
 *
 * Derived from the registry rather than listed, for the same reason
 * BACKUP_ELIGIBLE_RUNTIMES is: a new runtime is included or excluded by what it
 * declares, not by whether someone remembered to edit a second place.
 */
export const SCALE_TO_ZERO_RUNTIMES: ReadonlyArray<string> =
  Object.values(RUNTIMES).filter(r => r.statePersistence === 'replicated').map(r => r.key);

// ── tenancy ─────────────────────────────────────────────────────────────────

/** Must every workload on one runner instance belong to the same org? */
export const runnerIsExclusive = (runtimeKey: string): boolean =>
  RUNTIMES[runtimeKey]?.tenantBoundary === 'runner';

/**
 * May this runner take this workload?
 *
 * `runnerOrgId` is the org whose workloads the runner instance already holds,
 * or null for an empty one. For a 'workload'-boundary runtime the answer is
 * always yes — a microVM carries its own boundary. For a 'runner'-boundary
 * runtime it is yes only when the runner is empty or already this org's.
 *
 * A PURE FUNCTION, deliberately, so the rule can be tested exhaustively without
 * a database and so the scheduler's SQL and this agree by construction rather
 * than by review. The failure it prevents is not a performance problem: it is
 * one org's Worker sharing a V8 heap with another's.
 */
export function runnerAdmits(
  runtimeKey: string,
  runnerOrgId: string | null | undefined,
  workloadOrgId: string,
): boolean {
  if (!knownRuntime(runtimeKey)) return false;
  if (!runnerIsExclusive(runtimeKey)) return true;
  // An unknown occupant is NOT treated as empty. A runner whose tenant the
  // control plane cannot name is one it cannot prove is safe to share.
  if (runnerOrgId === null || runnerOrgId === undefined) return true;
  return runnerOrgId === workloadOrgId;
}

// Can this host execute this runtime? The scheduler should consult this when
// placing a non-microVM sandbox. Today it is true for microVM on every host and
// is NOT yet wired into schedule() — wiring it is step 4 of adding a backend.
export function hostSupportsRuntime(host: { metadata?: unknown } | null | undefined, runtimeKey: string): boolean {
  const rk = runnerKindForRuntime(runtimeKey);
  if (!rk) return false;
  return hostRunnerKinds(host).includes(rk);
}

/**
 * Runtimes whose on-host storage is a CACHE rather than the state itself.
 *
 * Derived from runnerKind rather than listed, so a runtime cannot be in this set
 * and not in the predicate by an editing mistake. For such a runtime the right
 * repair after losing a host is to boot the template again elsewhere and let the
 * runtime read its own state back -- restoring a rootfs image would restore a
 * cache over live state.
 *
 * THIS RELEASE SHIPS NO 'isolate' RUNNER, so this list is EMPTY and every caller
 * short-circuits on it. That is the correct behaviour and not a stub: the
 * derivation is the real one, and it starts returning entries the moment a
 * runtime with that runner kind is added back. It lives here, beside RUNTIMES,
 * rather than in the module that owns the excluded runtime -- the reconciler
 * needed exactly this one symbol from that 161-line module, and importing a
 * whole feature to reach one derived constant is how an exclusion leaks.
 */
export const TEMPLATE_RECOVERABLE_RUNTIMES: ReadonlyArray<string> =
  Object.keys(RUNTIMES).filter(storageIsHostManaged);

/** A runner whose storage the HOST manages, so its disk is not authoritative. */
export function storageIsHostManaged(runtimeKey: string): boolean {
  return RUNTIMES[runtimeKey]?.runnerKind === 'isolate';
}
