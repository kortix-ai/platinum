import { expect, test } from 'bun:test';
import { SHUN_MS, eligible, isShunned, pick, shun, type Spreadable } from './spread';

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

test('a VM that could not be reached is left alone for a while, and what is remembered is bounded', () => {
  shun('a', undefined, 1000);
  expect([isShunned('a', 80, 1000 + SHUN_MS - 1), isShunned('b', 80, 1000), isShunned('a', 80, 1000 + SHUN_MS)]).toEqual([true, false, false]);
  for (let i = 0; i < 30_000; i++) shun(`v${i}`, i % 2 ? 81 : undefined, 5000);
  expect(isShunned('v29999', 81, 5000)).toBe(true);
  expect(isShunned('v0', 80, 5000)).toBe(false);
});

test('a closed port is left alone by itself; a VM that cannot be reached is, on every port', () => {
  shun('c', 81, 1000);
  expect([80, 81].map((port) => isShunned('c', port, 1000))).toEqual([false, true]);
  expect(isShunned('c', 81, 1000 + SHUN_MS)).toBe(false);
  shun('c', undefined, 1000);
  expect([80, 81].map((port) => isShunned('c', port, 1000))).toEqual([true, true]);
});
