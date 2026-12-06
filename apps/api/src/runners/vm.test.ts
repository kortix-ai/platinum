// The demand arithmetic: how many runner VMs a pass starts, within the org's
// cap and the process's spawn cap, oldest waiting job first. And the one
// verdict a debug hold changes.

import { test, expect } from 'bun:test';
import { COMPLETION_GRACE_MS, MAX_VM_MS, nextOrgOfPass, planSpawns, surplusOf, verdict, type Demand } from './vm';

test('a held VM outlives its finished job, not the age backstop', () => {
  const v = { state: 'busy' as const, createdAt: 0, readyAt: 1, busyAt: 2, sandbox: 'running', jobStatus: 'completed', spawning: false };
  expect(verdict(v, 10)).toBe('job finished');
  expect(verdict({ ...v, held: true }, 10)).toBeNull();
  expect(verdict({ ...v, held: true, busyAt: MAX_VM_MS - 10 }, MAX_VM_MS + 1)).toBe('outlived VM age limit');
  // A held VM whose sandbox died still goes.
  expect(verdict({ ...v, held: true, sandbox: 'stopped' }, 10)).toBe('sandbox stopped');
});

test('a finished job\'s VM waits for run-job.sh up to the completion grace', () => {
  const v = { state: 'busy' as const, createdAt: 0, readyAt: 1, busyAt: 2, sandbox: 'running', jobStatus: 'completed', spawning: false, jobCompletedAt: 1_000 };
  expect(verdict(v, 1_000 + COMPLETION_GRACE_MS)).toBeNull();
  expect(verdict(v, 1_001 + COMPLETION_GRACE_MS)).toBe('job finished');
  // A job still running is not finished, however long the grace.
  expect(verdict({ ...v, jobStatus: 'in_progress' }, 1_001 + COMPLETION_GRACE_MS)).toBeNull();
});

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

test('a woken org goes ahead of the line once per pass; a steady stream of its wakes cannot hold the pass open', () => {
  const line = ['a', 'b', 'c'];
  const woken = new Set<string>(['c']);
  const jumped = new Set<string>();
  const order: string[] = [];
  for (let i = 0; i < 50; i++) {
    const next = nextOrgOfPass(line, woken, jumped);
    if (!next) break;
    order.push(next.orgId + (next.woken ? '*' : ''));
    // Every org's pass makes a wake for 'c' (and once for 'b'), as its webhooks keep arriving.
    woken.add('c');
    if (next.orgId === 'a') woken.add('b');
  }
  // c jumps once (its line visit dropped), a goes, b jumps once (its line visit dropped): then the pass ends.
  expect(order).toEqual(['c*', 'a', 'b*']);
  // The wakes that came after their org's turn wait for the next pass.
  expect([...woken]).toEqual(['c']);
  expect(nextOrgOfPass([], new Set(), new Set())).toBeNull();
});
