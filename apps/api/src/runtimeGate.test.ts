// The gate that refuses an operation a runtime never claimed. Its two failure
// modes are opposite and both bad: too narrow and /exec on a cell hangs on a
// guest with no agent; too wide and it refuses something that works today.
import { test, expect } from 'bun:test';
import { requiredCapability, runtimeRefusal, createCapabilityRefusal, GATED_ROUTES } from './runtimeGate';
import { RUNTIMES } from './runtimes';

test('INERT for microVMs — it cannot change any behaviour that exists today', () => {
  // Every sandbox is a microVM, and a microVM supports everything gated here.
  for (const r of GATED_ROUTES) {
    expect(RUNTIMES.microvm.capabilities[r.cap], `microvm.${r.cap}`).toBe(true);
  }
  for (const p of ['/sbx_A/exec', '/sbx_A/files/list', '/sbx_A/snapshot', '/sbx_A/resize', '/sbx_A/terminal']) {
    expect(runtimeRefusal(p, 'microvm'), p).toBeNull();
    expect(runtimeRefusal(p, null), `${p} (runtime omitted = microvm)`).toBeNull();
  }
});



test('control-plane routes are never gated — they mean the same for every runtime', () => {
  for (const p of ['/sbx_A', '/sbx_A/logs', '/sbx_A/metrics', '/sbx_A/state',
                   '/sbx_A/ports', '/sbx_A/backup', '/sbx_A/restore-from-backup']) {
    expect(requiredCapability(p), p).toBeNull();
  }
});


test('FAIL-OPEN on an unknown runtime — a rollback must not become an outage', () => {
  // A row carrying a runtime this build does not know means the PREVIOUS build
  // served it. Refusing every operation on it would turn a rollback into an
  // outage; the create path is where an unknown runtime is rejected, and there
  // it costs one create instead of every request to every existing sandbox.
  expect(runtimeRefusal('/sbx_A/exec', 'runtime_from_the_future')).toBeNull();
});

test('path matching is anchored — a lookalike route is not silently gated', () => {
  // These must NOT match: gating them would refuse a route that works.
  for (const p of ['/sbx_A/execute', '/sbx_A/exec/deep', '/sbx_A/resized',
                   '/sbx_A/filesystem-report', '/sbx_A/terminals-count']) {
    expect(requiredCapability(p), p).toBeNull();
  }
  // …and these must: a sub-path of a gated tree is still that tree.
  for (const p of ['/sbx_A/files/stat', '/sbx_A/snapshots/snap_1', '/sbx_A/terminal/ws',
                   '/sbx_A/volumes/vol_1']) {
    expect(requiredCapability(p), p).toBeTruthy();
  }
});

test('every gated route names a real capability', () => {
  const caps = Object.keys(RUNTIMES.microvm.capabilities);
  for (const r of GATED_ROUTES) {
    expect(caps, `unknown capability '${r.cap}'`).toContain(r.cap);
    expect(r.what.length).toBeGreaterThan(3);
  }
});

// ── create-time capabilities ────────────────────────────────────────────────

test('a microVM can do both, so nothing existing changes', () => {
  expect(RUNTIMES.microvm.capabilities.gpu).toBe(true);
  expect(RUNTIMES.microvm.capabilities.customImage).toBe(true);
  expect(createCapabilityRefusal('microvm', { gpus: 4 })).toBeNull();
  expect(createCapabilityRefusal('microvm', { image: { base_image: 'x' } })).toBeNull();
  expect(createCapabilityRefusal(undefined, { gpus: 8, image: {} })).toBeNull();
});



test('an unknown runtime is left to the create path to reject', () => {
  // Refusing here too would answer with the wrong error for a runtime the
  // registry has never heard of.
  expect(createCapabilityRefusal('nonsense', { gpus: 4, image: {} })).toBeNull();
});

test('FENCE: the check runs before the inline build', async () => {
  // The whole point of its position. If it moves below resolveImageSpecToTemplate
  // the platform goes back to building a template and then throwing it away.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(import.meta.dir, 'api', 'sandboxes.ts'), 'utf8');
  const check = src.indexOf('createCapabilityRefusal(runtime,');
  const build = src.indexOf('resolveImageSpecToTemplate');
  expect(check, 'the create-time capability check is gone').toBeGreaterThan(0);
  expect(build).toBeGreaterThan(0);
  expect(check, 'the capability check must precede the inline image build').toBeLessThan(build);
});


test('and a microVM forks and clones exactly as before', () => {
  // These are the product for a microVM. Gating them for everything would be a
  // far worse bug than the one being fixed.
  for (const path of ['/sbx_A/fork', '/sbx_A/clone', '/sbx_A/restore', '/sbx_A/restore-from-backup']) {
    expect(runtimeRefusal(path, 'microvm'), path).toBeNull();
    expect(runtimeRefusal(path, null), `${path} (default runtime)`).toBeNull();
  }
});

test('restore-from-backup stays UNGATED, and that is a considered distinction', () => {
  // A backup is an S3 tarball of the sandbox — a different mechanism from the
  // `snapshot` capability — and it restores IN PLACE, same sandbox id. No second
  // node, so no split ownership. For a cell it is pointless rather than
  // dangerous: celld's state is in the bucket, so a restored rootfs reads
  // current state anyway.
  //
  // I gated it in the first version of this change and an existing test caught
  // it. Pinned so the next reader does not repeat the reach.
  expect(runtimeRefusal('/sbx_A/restore-from-backup', 'cell')).toBeNull();
  expect(requiredCapability('/sbx_A/restore-from-backup')).toBeNull();
});

test('FENCE: every sandbox.start enqueue carries runtime and orgId', async () => {
  // A cell's credential is DERIVED PER HOST, so a start that omits these leaves
  // the guest holding whichever host's credential was baked into its stop-snap.
  // The new host's gateway then 403s every storage request, for the life of the
  // sandbox, with a symptom that reads as permissions rather than placement.
  //
  // I fixed two of these and missed three — including migration.ts, which is THE
  // cross-host path. Counting them is the only way not to miss the next one.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const missing: string[] = [];
  for (const rel of ['api/sandboxes.ts', 'migration.ts']) {
    const src = readFileSync(join(import.meta.dir, rel), 'utf8');
    let i = src.indexOf(`op: 'sandbox.start'`);
    while (i >= 0) {
      const line = src.slice(0, i).split('\n').length;
      // The payload follows within a few lines of the op.
      const window = src.slice(i, i + 500);
      if (!/\bruntime:/.test(window) || !/\borgId:/.test(window)) {
        missing.push(`${rel}:${line}`);
      }
      i = src.indexOf(`op: 'sandbox.start'`, i + 1);
    }
  }
  expect(missing,
    `these sandbox.start enqueues omit runtime/orgId, so a cell started there loses storage silently`)
    .toEqual([]);
});

// COVERAGE THAT LEFT WITH THE CELL RUNTIME. The cases removed here asserted on
// the cell runtime or its backend, neither of which this release ships. They are
// inapplicable rather than weakened, and are recoverable verbatim from the commit
// that removed them, and from main.
