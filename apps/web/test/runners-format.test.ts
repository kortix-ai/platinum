import { expect, test } from 'bun:test';
import { change, dur, labelShort } from '../app/dashboard/RunnersTab';

test('durations, labels and changes read the way the Runners pages show them', () => {
  expect([dur(null), dur(42_000), dur(125_000), dur(3_725_000)]).toEqual(['—', '42s', '2m 05s', '1h 02m']);
  expect(labelShort('platinum-4vcpu-ubuntu-2404')).toBe('4 vCPU · 24.04');
  expect(labelShort('platinum-8vcpu-ubuntu-2204-arm')).toBe('8 vCPU · 22.04 · arm');
  // Nothing to compare against is no change at all, not +∞ or 0%.
  expect([change(120, 100), change(80, 100), change(5, 0), change(null, 3)]).toEqual(['+20%', '−20%', null, null]);
});
