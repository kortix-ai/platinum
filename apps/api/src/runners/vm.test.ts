// The demand arithmetic: how many runner VMs a pass starts, within the org's
// cap and the process's spawn cap, oldest waiting job first.

import { test, expect } from 'bun:test';
import { planSpawns, surplusOf, type Demand } from './vm';

const d = (pool: string, queued: number, unbound: number, oldestQueuedAt: number, label = 'platinum-2vcpu-ubuntu-2404'): Demand =>
  ({ pool, label, queued, unbound, oldestQueuedAt });

test('the shortfall is queued jobs no unbound VM covers', () => {
  expect(planSpawns([d('a/x', 3, 1, 0)], 0, 16, 20)).toEqual([{ pool: 'a/x', label: 'platinum-2vcpu-ubuntu-2404', n: 2 }]);
  // Covered, or over-covered: nothing to start.
  expect(planSpawns([d('a/x', 2, 2, 0), d('a/y', 1, 4, 0)], 0, 16, 20)).toEqual([]);
});

test('the org cap and the spawn cap bound the total, oldest waiting job first', () => {
  const demand = [d('a/new', 5, 0, 200), d('a/old', 5, 0, 100)];
  // 18 of 20 live: room for 2, and they go to the job that has waited longest.
  expect(planSpawns(demand, 18, 16, 20)).toEqual([{ pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 2 }]);
  // The process's spawn room is the tighter bound.
  expect(planSpawns(demand, 0, 7, 20)).toEqual([
    { pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 5 },
    { pool: 'a/new', label: 'platinum-2vcpu-ubuntu-2404', n: 2 },
  ]);
  // At or past either cap (reaping VMs can leave the org over it): none.
  expect(planSpawns(demand, 20, 16, 20)).toEqual([]);
  expect(planSpawns(demand, 25, 16, 20)).toEqual([]);
  expect(planSpawns(demand, 0, 0, 20)).toEqual([]);
});

test('surplus is unbound VMs beyond the queued jobs', () => {
  expect(surplusOf(0, 2)).toBe(2);
  expect(surplusOf(3, 2)).toBe(0);
  expect(surplusOf(2, 2)).toBe(0);
});
