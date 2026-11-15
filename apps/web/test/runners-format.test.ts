// node:test like the other web tests: the web tsconfig has no bun types.
import test from 'node:test';
import assert from 'node:assert/strict';
import { change, dur, labelShort } from '../app/dashboard/RunnersTab';

test('durations, labels and changes read the way the Runners pages show them', () => {
  assert.deepEqual([dur(null), dur(42_000), dur(125_000), dur(3_725_000)], ['—', '42s', '2m 05s', '1h 02m']);
  assert.equal(labelShort('platinum-4vcpu-ubuntu-2404'), '4 vCPU · 24.04');
  assert.equal(labelShort('platinum-8vcpu-ubuntu-2204-arm'), '8 vCPU · 22.04 · arm');
  // Nothing to compare against is no change at all, not +∞ or 0%.
  assert.deepEqual([change(120, 100), change(80, 100), change(5, 0), change(null, 3)], ['+20%', '−20%', null, null]);
});
