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
// How finished an AVAILABLE runtime is, for people choosing one. Shown, never
// gated on: status decides whether create boots it; stage only labels it.
export type RuntimeStage = 'beta';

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
  stage?: RuntimeStage;    // 'beta' = available, still maturing; shown next to the label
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
  // PLANNED — structure only, same rules as `wasm` above.
  //
  // A DURABLE CELL: a named, single-threaded V8 isolate with a private SQLite
  // database, continuously replicated to object storage (celld's model, which
  // is Cloudflare's Durable Objects). Deliberately a SEPARATE key from `wasm`:
  // that entry describes an EPHEMERAL backend (hasPersistentDisk false, no
  // pause/resume, no snapshot) and a cell is the opposite — durability is the
  // entire point. Reusing it would put a lie in the capability table that the
  // scheduler and biller then read. `wasm` stays unclaimed for a Wasmtime/Spin
  // -class backend where the wasm sandbox IS the isolation boundary; here wasm
  // would run INSIDE V8 and is a language option, not a boundary.
  //
  // Isolation is 'v8-isolate' — strictly weaker than a microVM, so a cell
  // runtime is only safe when every cell on one runner belongs to ONE tenant
  // (celld's own docs: "not safe for hostile multi-tenant use"). The tenant
  // boundary stays the hypervisor; runnerKind 'isolate' keeps these off every
  // host until one explicitly advertises that runner.
  //
  // Capabilities measured against celld v0.3.0 (2026-08-27) and re-checked on
  // v0.6.2 (2026-10-19, verify/workers-parity on dev):
  //   pauseResume  /stop keeps the disk, /start COLD-BOOTS: the host skips the
  //                memory image for a cell (state is in the bucket) and first
  //                lets celld hand off (infra/celld/celld-stop.sh). Measured on
  //                dev 2026-09-05: API says running 1.5 s after /start, celld
  //                listening ≈ 2.9 s; the "0.99 ms warm read" is celld's DO
  //                hibernation inside a running node, not this transition.
  //   snapshot     FALSE on purpose — LTX replication already IS a continuous
  //                snapshot; a second VM-level one would be a stale duplicate
  //   exec/pty     a cell is not a shell
  //   files        storage is a SQLite handle, not a filesystem
  cell: {
    key: 'cell',
    label: 'Durable cell',
    status: 'available',
    stage: 'beta',
    // Create answers 501 until an operator enables flags.cell_runtime_enabled.
    // This text is what a customer reads (GET /v1/runtimes, the dashboard picker).
    description: 'A stateful V8 isolate for a Worker, with a private SQLite database replicated to object storage. Platinum manages its runner.',
    runnerKind: 'isolate',
    isolation: 'v8-isolate',
    // ONE ORG PER RUNNER. Cells are isolates inside one celld process; an
    // escape reads the neighbour's SQLite. This is the field that makes the
    // paragraph above enforceable.
    tenantBoundary: 'runner',
    // LTX streams the cell's SQLite to the bucket as it runs, so a stopped cell
    // needs no snapshot and a started one rebuilds from object storage. This is
    // what makes scale-to-zero cheap for this runtime and only this one.
    statePersistence: 'replicated',
    // Billed EXACTLY like a microVM today, because billing.ts is runtime-blind
    // and meters the sandbox row. This said ['cpu','ram','requests'] — wrong
    // twice: nothing counts a request, and storage IS charged. Per-request is
    // the right model for a runtime whose cells hibernate to nothing, and it is
    // one of the things that must be built before the operator flag is turned
    // on. It is not built.
    resources: { cpuUnit: 'cpu-ms', memoryUnit: 'mib', hasPersistentDisk: true, billed: ['cpu', 'ram', 'storage', 'requests'] },
    capabilities: {
      exec: false, pty: false, files: false, snapshot: false, pauseResume: true,
      volumes: false, gpu: false, resize: false, customImage: false,
    },
  },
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
