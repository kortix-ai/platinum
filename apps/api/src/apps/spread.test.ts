import { expect, test } from 'bun:test';
import { eligible, pick, type Spreadable } from './spread';

const vm = (sbxId: string, state = 'running', well = true): Spreadable => ({ sbxId, state, well });
const ids = (vms: Spreadable[]) => eligible(vms).map((v) => v.sbxId).join('');

test('the VMs to choose from', () => {
  expect(ids([vm('a', 'stopped', false)])).toBe('a');                                       // the only one, whatever it is: asleep, say
  expect(ids([vm('a'), vm('b')])).toBe('ab');
  expect(ids([vm('a', 'stopped'), vm('b')])).toBe('b');                                     // down
  expect(ids([vm('a', 'stopped'), vm('b', 'stopped')])).toBe('ab');                         // all down
  expect(ids([vm('a', 'running', false), vm('b')])).toBe('b');                              // half pass
  expect(ids([vm('a', 'running', false), vm('b', 'running', false), vm('c')])).toBe('abc'); // fewer than half pass
  expect(ids([vm('a', 'running', false), vm('b', 'stopped', false), vm('c')])).toBe('ac');  // and the one that is down stays out
  expect(ids([vm('a', 'running', false), vm('b', 'running', false)])).toBe('ab');
});

test('close to even, and away from a VM that is busier', () => {
  const vms = ['a', 'b', 'c', 'd'].map((id) => vm(id));
  const count = (open: Record<string, number>) => {
    const n: Record<string, number> = { a: 0, b: 0, c: 0, d: 0 };
    for (let i = 0; i < 8000; i++) n[pick(vms, (id) => open[id] ?? 0).sbxId]!++;
    return n;
  };
  for (const n of Object.values(count({}))) expect(Math.abs(n - 2000)).toBeLessThan(300);
  expect(count({ a: 9 }).a).toBe(0); // it never wins of two
  expect(pick([vm('a')], () => 5).sbxId).toBe('a');
});
