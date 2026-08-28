// The gate that refuses an operation a runtime never claimed. Its two failure
// modes are opposite and both bad: too narrow and /exec on a cell hangs on a
// guest with no agent; too wide and it refuses something that works today.
import { test, expect } from 'bun:test';
import { requiredCapability, runtimeRefusal, GATED_ROUTES } from './runtimeGate';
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

test('a cell is refused exactly what it does not declare', () => {
  const refused = ['/sbx_A/exec', '/sbx_A/run-code', '/sbx_A/terminal', '/sbx_A/files',
                   '/sbx_A/files/list', '/sbx_A/snapshot', '/sbx_A/snapshots',
                   '/sbx_A/archive', '/sbx_A/resize', '/sbx_A/volumes'];
  for (const p of refused) {
    const r = runtimeRefusal(p, 'cell');
    expect(r, `${p} must be refused`).toBeTruthy();
    expect(r!.status).toBe(501);
    expect(r!.body.code).toBe('runtime_capability_unsupported');
    expect(r!.body.runtime).toBe('cell');
  }
});

test('a cell keeps what it DOES declare — pauseResume is the product', () => {
  // celld hibernates a cell and wakes it in 69.8 ms. /stop and /start must work.
  expect(RUNTIMES.cell.capabilities.pauseResume).toBe(true);
  for (const p of ['/sbx_A/stop', '/sbx_A/start', '/sbx_A/logs', '/sbx_A/state', '/sbx_A']) {
    expect(runtimeRefusal(p, 'cell'), p).toBeNull();
  }
});

test('control-plane routes are never gated — they mean the same for every runtime', () => {
  for (const p of ['/sbx_A', '/sbx_A/logs', '/sbx_A/metrics', '/sbx_A/state',
                   '/sbx_A/ports', '/sbx_A/backup', '/sbx_A/restore-from-backup']) {
    expect(requiredCapability(p), p).toBeNull();
  }
});

test('the error names the runtime AND the capability, so a caller can act on it', () => {
  const r = runtimeRefusal('/sbx_A/exec', 'cell')!;
  expect(r.body.capability).toBe('exec');
  expect(r.body.error).toContain('cell');
  expect(r.body.error).toContain('Durable cell');   // the human label
  expect(r.body.error).toContain('running a command');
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
