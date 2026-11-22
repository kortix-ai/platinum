// node:test like the other web tests: the web tsconfig has no bun types.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canShell, change, convertWorkflow, dur, labelShort } from '../app/dashboard/RunnersTab';

test('a debug shell is offered only on a live runner VM that has its sandbox', () => {
  for (const st of ['booting', 'idle', 'busy']) assert.equal(canShell(st, 'sbx_1'), true, st);
  for (const st of ['creating', 'reaping', 'done', 'failed', null]) assert.equal(canShell(st, 'sbx_1'), false, String(st));
  assert.equal(canShell('busy', null), false);
});

test('durations, labels and changes read the way the Runners pages show them', () => {
  assert.deepEqual([dur(null), dur(42_000), dur(125_000), dur(3_725_000)], ['—', '42s', '2m 05s', '1h 02m']);
  assert.equal(labelShort('platinum-4vcpu-ubuntu-2404'), '4 vCPU · 24.04');
  assert.equal(labelShort('platinum-8vcpu-ubuntu-2204-arm'), '8 vCPU · 22.04 · arm');
  // Nothing to compare against is no change at all, not +∞ or 0%.
  assert.deepEqual([change(120, 100), change(80, 100), change(5, 0), change(null, 3)], ['+20%', '−20%', null, null]);
});

test('a workflow moves to Platinum one runs-on line at a time, and macOS stays', () => {
  const yaml = [
    'jobs:', '  a:', '    runs-on: ubuntu-latest', '  b:', "    runs-on: 'ubuntu-22.04'  # pinned", '  c:', '    runs-on: ubuntu-latest-8-cores',
    '  d:', '    runs-on: ubuntu-24.04-arm', '  e:', '    runs-on: macos-latest', '  f:', '    runs-on: vulcan-2vcpu-ubuntu-2404',
  ].join('\n');
  const r = convertWorkflow(yaml, 4);
  const out = r.yaml.split('\n');
  assert.equal(out[2], '    runs-on: platinum-4vcpu-ubuntu-2404');
  assert.equal(out[4], "    runs-on: 'platinum-4vcpu-ubuntu-2204'  # pinned");
  assert.equal(out[6], '    runs-on: platinum-8vcpu-ubuntu-2404');
  assert.equal(out[8], '    runs-on: platinum-4vcpu-ubuntu-2404-arm');
  assert.equal(out[10], '    runs-on: macos-latest');
  assert.equal(out[12], '    runs-on: platinum-2vcpu-ubuntu-2404');
  assert.deepEqual([r.changes.length, r.skipped.map((s) => s.value)], [5, ['macos-latest']]);
});
