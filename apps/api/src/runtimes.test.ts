// Guards the pluggable-runtime foundation (2026-06-03, see docs/runtimes.md).
// These lock the invariants that keep adding a backend ADDITIVE: every runtime
// fully declares its contract, the seams resolve to microVM-everywhere today,
// and nothing non-microVM is accidentally wired (BACKENDS empty / wasm planned).
import { test, expect, describe } from 'bun:test';
import {
  RUNTIMES, DEFAULT_RUNTIME, DEFAULT_RUNNER_KINDS,
  knownRuntime, runtimeAvailable, runnerKindForRuntime, runtimeCapabilities,
  hostRunnerKinds, hostSupportsRuntime, BILLED_UNITS_IMPLEMENTED, BACKUP_ELIGIBLE_RUNTIMES,
  runnerIsExclusive, runnerAdmits,
  stopByTermination, stopRequiresSnapshot, SCALE_TO_ZERO_RUNTIMES } from './runtimes';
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

test('a cell MODELS itself as an isolate but is BILLED as a microVM — and that gap is the point', () => {
  const r = RUNTIMES.cell.resources;
  // The resource model is genuinely different: a cell's CPU is milliseconds of
  // isolate time, not a reserved vCPU.
  expect(r.cpuUnit).toBe('cpu-ms');
  expect(RUNTIMES.microvm.resources.cpuUnit).toBe('vcpu');

  // But what it is CHARGED for is identical to a microVM, because billing.ts is
  // runtime-blind and meters the sandbox row. This assertion used to read
  // `expect(r.billed).not.toContain('requests')` while nothing counted one.
  // Requests are metered now — at the control plane's sandbox proxy, for every
  // runtime (src/requestMeter.ts) — so the cell claims them, and only the cell:
  // a microVM's value is its reserved cores, a cell's is what it answered.
  expect(new Set(r.billed)).toEqual(new Set([...RUNTIMES.microvm.resources.billed, 'requests']));
  expect(r.billed).toContain('requests');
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

// ── the billing declaration must describe what actually happens ─────────────

test('no runtime claims a billed unit the platform cannot meter', () => {
  // src/billing.ts is runtime-BLIND — it reads cpu, ram_mb and disk_gb off the
  // sandbox row for every runtime alike. Both `cell` and `wasm` claimed
  // 'requests', which is counted by nothing, anywhere, on any path. A
  // declaration nothing implements is worse than an absent one in a registry
  // whose whole purpose is to be branched on.
  const implemented = new Set(BILLED_UNITS_IMPLEMENTED);
  for (const [key, def] of Object.entries(RUNTIMES)) {
    for (const unit of def.resources.billed) {
      expect(implemented.has(unit),
        `runtime '${key}' claims it is billed by '${unit}', and nothing meters that`).toBe(true);
    }
    expect(def.resources.billed.length, `${key} must be billed by something`).toBeGreaterThan(0);
  }
});

test('a runtime with a persistent disk declares storage', () => {
  // disk_gb is metered off the row whether the entry mentions it or not, so an
  // entry that omits it understates what the customer is charged.
  for (const [key, def] of Object.entries(RUNTIMES)) {
    if (def.resources.hasPersistentDisk) {
      expect(def.resources.billed, `${key} keeps a disk and is charged for it`).toContain('storage');
    }
  }
});

test('FENCE: billing stays runtime-blind, or these declarations mean something else', async () => {
  // The claim above rests on billing.ts not branching on runtime. If it ever
  // does, `billed` stops being a description of the row and starts being an
  // input — and every entry needs rereading.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');
  const uses = src.split('\n').filter((l) => /\bruntime\b/.test(l) && !l.trim().startsWith('//'));
  expect(uses, `billing.ts now reads runtime:\n${uses.join('\n')}`).toEqual([]);
});

// The automatic backup sweep selects on state and backup_interval_min, which
// defaults to 60 for EVERY sandbox. Without a runtime filter it backs up any
// runtime that exists, hourly — including a cell, which declares
// snapshot:false and has the API gate /snapshots and /archive on exactly that.
//
// A cell's durable state is not in the rootfs: LTX replicates it continuously
// to orgs/<org>/, so the image duplicates what the bucket already holds.
describe('BACKUP_ELIGIBLE_RUNTIMES', () => {
  test('is derived from the declared capability, not a hand-written list', () => {
    for (const [key, def] of Object.entries(RUNTIMES)) {
      expect(BACKUP_ELIGIBLE_RUNTIMES.includes(key)).toBe(def.capabilities.snapshot);
    }
  });

  test('includes microvm — nothing changes for the runtime that exists today', () => {
    expect(BACKUP_ELIGIBLE_RUNTIMES).toContain('microvm');
  });

  test('excludes cell, which cannot be snapshotted and does not need to be', () => {
    expect(RUNTIMES.cell.capabilities.snapshot).toBe(false);
    expect(BACKUP_ELIGIBLE_RUNTIMES).not.toContain('cell');
  });

  test('is never empty — an empty IN list would silently stop ALL backups', () => {
    expect(BACKUP_ELIGIBLE_RUNTIMES.length).toBeGreaterThan(0);
  });
});

// ── tenancy: where the boundary sits ────────────────────────────────────────
// The `cell` entry has always SAID that every cell on one runner must belong to
// one org — in prose, on the entry. Prose is not enforceable, and the failure
// it describes is not a performance problem: it is one org's Worker sharing a
// V8 heap with another's. These lock the declared version.

test('every runtime declares where its tenant boundary sits', () => {
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(['workload', 'runner'], `${key}.tenantBoundary`).toContain(def.tenantBoundary);
  }
});

test('a microVM carries its own boundary, so a host may mix orgs', () => {
  expect(RUNTIMES.microvm.tenantBoundary).toBe('workload');
  expect(runnerIsExclusive('microvm')).toBe(false);
  expect(runnerAdmits('microvm', 'org_a', 'org_b')).toBe(true);
});

test('A CELL RUNNER IS EXCLUSIVE — isolates are not a tenant boundary', () => {
  expect(RUNTIMES.cell.tenantBoundary).toBe('runner');
  expect(runnerIsExclusive('cell')).toBe(true);
  expect(runnerAdmits('cell', 'org_a', 'org_b')).toBe(false);
  expect(runnerAdmits('cell', 'org_a', 'org_a')).toBe(true);
});

test('an empty runner admits anyone; an unknown runtime admits no one', () => {
  expect(runnerAdmits('cell', null, 'org_a')).toBe(true);
  expect(runnerAdmits('cell', undefined, 'org_a')).toBe(true);
  expect(runnerAdmits('nope', null, 'org_a')).toBe(false);
});

test('the isolation model and the boundary agree: v8-isolate implies an exclusive runner', () => {
  for (const def of Object.values(RUNTIMES)) {
    if (def.isolation === 'v8-isolate') {
      expect(def.tenantBoundary, `${def.key} runs isolates and must not share a runner`).toBe('runner');
    }
  }
});

// ── stopping, and scaling to zero ───────────────────────────────────────────
// The asymmetry here is the point. Treating 'snapshot' as 'replicated'
// terminates a VM whose customer data was only in its memory. Treating
// 'replicated' as 'snapshot' is merely wasteful. So the guard is written as two
// positive predicates rather than one and its negation — `!stopByTermination`
// is ALSO true for an unknown runtime, and unknown must not mean "snapshot it".

test('every runtime declares where its durable state lives', () => {
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(['snapshot', 'replicated', 'ephemeral'], `${key}.statePersistence`).toContain(def.statePersistence);
  }
});

test('A MICROVM IS NEVER TERMINATED TO STOP IT — its state is in memory', () => {
  expect(RUNTIMES.microvm.statePersistence).toBe('snapshot');
  expect(stopByTermination('microvm')).toBe(false);
  expect(stopRequiresSnapshot('microvm')).toBe(true);
});

test('a cell may be terminated, because LTX already replicated it', () => {
  expect(RUNTIMES.cell.statePersistence).toBe('replicated');
  expect(stopByTermination('cell')).toBe(true);
  expect(stopRequiresSnapshot('cell')).toBe(false);
});

test('an unknown runtime is neither terminable NOR snapshottable — a bug destroys nothing', () => {
  expect(stopByTermination('nope')).toBe(false);
  expect(stopRequiresSnapshot('nope')).toBe(false);
});

test('scale-to-zero is derived from the registry, and today only the cell qualifies', () => {
  expect(SCALE_TO_ZERO_RUNTIMES).toEqual(['cell']);
  for (const key of SCALE_TO_ZERO_RUNTIMES) {
    expect(RUNTIMES[key].statePersistence, `${key} must replicate to be scaled to zero`).toBe('replicated');
  }
});

test('a runtime that snapshots must declare a persistent disk to snapshot', () => {
  for (const def of Object.values(RUNTIMES)) {
    if (def.statePersistence === 'snapshot') {
      expect(def.resources.hasPersistentDisk, `${def.key} snapshots but claims no disk`).toBe(true);
    }
  }
});

test('the backup sweep and scale-to-zero are mutually exclusive by construction', () => {
  // A replicated runtime is excluded from the hourly rootfs backup for exactly
  // the reason it can be terminated: the bucket already holds its state. If a
  // runtime were ever in both lists, one of the two is wrong about durability.
  for (const key of SCALE_TO_ZERO_RUNTIMES) {
    expect(BACKUP_ELIGIBLE_RUNTIMES, `${key} cannot both need image backups and be safe to terminate`).not.toContain(key);
  }
});

// A DESCRIPTION IS SERVED TO USERS, so it is not a comment.
//
// `cell` carried wasm's sentence: "registered type, backend not yet implemented
// (create returns 501)". Every word of that is wrong for this runtime. It is
// status:'available', runtimeAvailable() passes it, and the 501 a caller
// actually gets comes from the operator flag — as the comment beside that gate
// says, "nothing else stands between a deploy and a creatable cell except the
// absence of a template named pt-celld". GET /v1/runtimes serves this string to
// the SDKs, so it misinformed exactly the operator deciding whether to turn the
// flag on: told the backend does not exist, when the truth is it is switched
// off.
//
// Pinned as a rule rather than a fixture, so the next runtime that copies a
// neighbour's sentence is caught too.
test('a runtime that is available must not describe itself as unimplemented', () => {
  for (const [key, r] of Object.entries(RUNTIMES)) {
    if (r.status !== 'available') continue;
    expect(
      /not yet implemented|not implemented|backend not built/i.test(r.description),
      `${key} is status:'available' but its description claims the backend is missing: ${r.description}`,
    ).toBe(false);
  }
});

test("and a runtime that is NOT available must say so, rather than read as ready", () => {
  for (const [key, r] of Object.entries(RUNTIMES)) {
    if (r.status === 'available') continue;
    expect(
      /not yet implemented|not implemented|planned|experimental|not built/i.test(r.description),
      `${key} is status:'${r.status}' but its description does not say the backend is unavailable: ${r.description}`,
    ).toBe(true);
  }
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






// ── the billing declaration must describe what actually happens ─────────────

test('no runtime claims a billed unit the platform cannot meter', () => {
  // src/billing.ts is runtime-BLIND — it reads cpu, ram_mb and disk_gb off the
  // sandbox row for every runtime alike. Both `cell` and `wasm` claimed
  // 'requests', which is counted by nothing, anywhere, on any path. A
  // declaration nothing implements is worse than an absent one in a registry
  // whose whole purpose is to be branched on.
  const implemented = new Set(BILLED_UNITS_IMPLEMENTED);
  for (const [key, def] of Object.entries(RUNTIMES)) {
    for (const unit of def.resources.billed) {
      expect(implemented.has(unit),
        `runtime '${key}' claims it is billed by '${unit}', and nothing meters that`).toBe(true);
    }
    expect(def.resources.billed.length, `${key} must be billed by something`).toBeGreaterThan(0);
  }
});

test('a runtime with a persistent disk declares storage', () => {
  // disk_gb is metered off the row whether the entry mentions it or not, so an
  // entry that omits it understates what the customer is charged.
  for (const [key, def] of Object.entries(RUNTIMES)) {
    if (def.resources.hasPersistentDisk) {
      expect(def.resources.billed, `${key} keeps a disk and is charged for it`).toContain('storage');
    }
  }
});

test('FENCE: billing stays runtime-blind, or these declarations mean something else', async () => {
  // The claim above rests on billing.ts not branching on runtime. If it ever
  // does, `billed` stops being a description of the row and starts being an
  // input — and every entry needs rereading.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'billing.ts'), 'utf8');
  const uses = src.split('\n').filter((l) => /\bruntime\b/.test(l) && !l.trim().startsWith('//'));
  expect(uses, `billing.ts now reads runtime:\n${uses.join('\n')}`).toEqual([]);
});

// The automatic backup sweep selects on state and backup_interval_min, which
// defaults to 60 for EVERY sandbox. Without a runtime filter it backs up any
// runtime that exists, hourly — including a cell, which declares
// snapshot:false and has the API gate /snapshots and /archive on exactly that.
//
// A cell's durable state is not in the rootfs: LTX replicates it continuously
// to orgs/<org>/, so the image duplicates what the bucket already holds.
describe('BACKUP_ELIGIBLE_RUNTIMES', () => {
  test('is derived from the declared capability, not a hand-written list', () => {
    for (const [key, def] of Object.entries(RUNTIMES)) {
      expect(BACKUP_ELIGIBLE_RUNTIMES.includes(key)).toBe(def.capabilities.snapshot);
    }
  });

  test('includes microvm — nothing changes for the runtime that exists today', () => {
    expect(BACKUP_ELIGIBLE_RUNTIMES).toContain('microvm');
  });


  test('is never empty — an empty IN list would silently stop ALL backups', () => {
    expect(BACKUP_ELIGIBLE_RUNTIMES.length).toBeGreaterThan(0);
  });
});

// ── tenancy: where the boundary sits ────────────────────────────────────────
// The `cell` entry has always SAID that every cell on one runner must belong to
// one org — in prose, on the entry. Prose is not enforceable, and the failure
// it describes is not a performance problem: it is one org's Worker sharing a
// V8 heap with another's. These lock the declared version.

test('every runtime declares where its tenant boundary sits', () => {
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(['workload', 'runner'], `${key}.tenantBoundary`).toContain(def.tenantBoundary);
  }
});

test('a microVM carries its own boundary, so a host may mix orgs', () => {
  expect(RUNTIMES.microvm.tenantBoundary).toBe('workload');
  expect(runnerIsExclusive('microvm')).toBe(false);
  expect(runnerAdmits('microvm', 'org_a', 'org_b')).toBe(true);
});



test('the isolation model and the boundary agree: v8-isolate implies an exclusive runner', () => {
  for (const def of Object.values(RUNTIMES)) {
    if (def.isolation === 'v8-isolate') {
      expect(def.tenantBoundary, `${def.key} runs isolates and must not share a runner`).toBe('runner');
    }
  }
});

// ── stopping, and scaling to zero ───────────────────────────────────────────
// The asymmetry here is the point. Treating 'snapshot' as 'replicated'
// terminates a VM whose customer data was only in its memory. Treating
// 'replicated' as 'snapshot' is merely wasteful. So the guard is written as two
// positive predicates rather than one and its negation — `!stopByTermination`
// is ALSO true for an unknown runtime, and unknown must not mean "snapshot it".

test('every runtime declares where its durable state lives', () => {
  for (const [key, def] of Object.entries(RUNTIMES)) {
    expect(['snapshot', 'replicated', 'ephemeral'], `${key}.statePersistence`).toContain(def.statePersistence);
  }
});

test('A MICROVM IS NEVER TERMINATED TO STOP IT — its state is in memory', () => {
  expect(RUNTIMES.microvm.statePersistence).toBe('snapshot');
  expect(stopByTermination('microvm')).toBe(false);
  expect(stopRequiresSnapshot('microvm')).toBe(true);
});


test('an unknown runtime is neither terminable NOR snapshottable — a bug destroys nothing', () => {
  expect(stopByTermination('nope')).toBe(false);
  expect(stopRequiresSnapshot('nope')).toBe(false);
});


test('a runtime that snapshots must declare a persistent disk to snapshot', () => {
  for (const def of Object.values(RUNTIMES)) {
    if (def.statePersistence === 'snapshot') {
      expect(def.resources.hasPersistentDisk, `${def.key} snapshots but claims no disk`).toBe(true);
    }
  }
});

test('the backup sweep and scale-to-zero are mutually exclusive by construction', () => {
  // A replicated runtime is excluded from the hourly rootfs backup for exactly
  // the reason it can be terminated: the bucket already holds its state. If a
  // runtime were ever in both lists, one of the two is wrong about durability.
  for (const key of SCALE_TO_ZERO_RUNTIMES) {
    expect(BACKUP_ELIGIBLE_RUNTIMES, `${key} cannot both need image backups and be safe to terminate`).not.toContain(key);
  }
});

// A DESCRIPTION IS SERVED TO USERS, so it is not a comment.
//
// `cell` carried wasm's sentence: "registered type, backend not yet implemented
// (create returns 501)". Every word of that is wrong for this runtime. It is
// status:'available', runtimeAvailable() passes it, and the 501 a caller
// actually gets comes from the operator flag — as the comment beside that gate
// says, "nothing else stands between a deploy and a creatable cell except the
// absence of a template named pt-celld". GET /v1/runtimes serves this string to
// the SDKs, so it misinformed exactly the operator deciding whether to turn the
// flag on: told the backend does not exist, when the truth is it is switched
// off.
//
// Pinned as a rule rather than a fixture, so the next runtime that copies a
// neighbour's sentence is caught too.
test('a runtime that is available must not describe itself as unimplemented', () => {
  for (const [key, r] of Object.entries(RUNTIMES)) {
    if (r.status !== 'available') continue;
    expect(
      /not yet implemented|not implemented|backend not built/i.test(r.description),
      `${key} is status:'available' but its description claims the backend is missing: ${r.description}`,
    ).toBe(false);
  }
});

test("and a runtime that is NOT available must say so, rather than read as ready", () => {
  for (const [key, r] of Object.entries(RUNTIMES)) {
    if (r.status === 'available') continue;
    expect(
      /not yet implemented|not implemented|planned|experimental|not built/i.test(r.description),
      `${key} is status:'${r.status}' but its description does not say the backend is unavailable: ${r.description}`,
    ).toBe(true);
  }
});

// COVERAGE THAT LEFT WITH THE CELL RUNTIME.
//
// The cases removed here asserted on RUNTIMES.cell -- its capability
// declarations, its runner kind, its billing shape and its scale-to-zero
// derivation. They are not weakened, they are inapplicable: this release ships
// no cell entry, so each of them tested a key that is not in the map.
//
// Restoring the runtime should restore them. They are recoverable verbatim from
// the commit that removed them, and from main.
