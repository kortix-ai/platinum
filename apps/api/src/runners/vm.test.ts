// The demand arithmetic: how many runner VMs a pass starts, within the org's
// cap and the process's spawn cap, oldest waiting job first. And the one
// verdict a debug hold changes. And the warm pool's arithmetic: its targets,
// the room it gets, and the idle TTL of its VMs.

import { test, expect } from 'bun:test';
import { COMPLETION_GRACE_MS, IDLE_TTL_MS, MAX_VM_MS, endState, planSpawns, planWarm, surplusOf, verdict, type Demand, type WarmWant } from './vm';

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

// ── the warm pool (runners/warmPool.ts) ─────────────────────────────────────

test('an idle VM goes at its pool\'s idle TTL: IDLE_TTL_MS, or the warm pool\'s own', () => {
  const v = { state: 'idle' as const, createdAt: 0, readyAt: 0, busyAt: null, sandbox: 'running', jobStatus: null, spawning: false };
  expect(verdict(v, IDLE_TTL_MS)).toBeNull();
  expect(verdict(v, IDLE_TTL_MS + 1)).toBe('idle past TTL');
  expect(verdict({ ...v, idleTtlMs: 30 * 60_000 }, IDLE_TTL_MS + 1)).toBeNull();
  expect(verdict({ ...v, idleTtlMs: 30 * 60_000 }, 30 * 60_000 + 1)).toBe('idle past TTL');
  expect(endState('idle past TTL')).toBe('done');
  expect(endState('warm VM no longer wanted')).toBe('done');
});

test('a pool\'s warm VMs are not surplus; VMs beyond its jobs and warm VMs are', () => {
  expect(surplusOf(0, 2, 2)).toBe(0);
  expect(surplusOf(1, 2, 2)).toBe(0);
  expect(surplusOf(0, 3, 2)).toBe(1);
  expect(surplusOf(0, 3)).toBe(3);
});

const L4 = 'platinum-4vcpu-ubuntu-2404';
const w = (pool: string, want: number, queued: number, unbound: number, label = L4): WarmWant => ({ pool, label, want, queued, unbound });

test('warm VMs fill each pool\'s target on top of its queued jobs, after the queued jobs\' own spawns', () => {
  const slots = () => new Map([[L4, 10]]);
  expect(planWarm([w('a', 2, 0, 0)], new Map(), 20, slots(), 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  // Two queued jobs, one VM already: the queued jobs' plan starts one, the warm pool adds its 2.
  expect(planWarm([w('a', 2, 2, 1)], new Map([['a', 1]]), 20, slots(), 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  // Already full.
  expect(planWarm([w('a', 2, 0, 2)], new Map(), 20, slots(), 1)).toEqual([]);
  // A job took a warm VM (it is busy, no longer unbound): one refill.
  expect(planWarm([w('a', 2, 0, 1)], new Map(), 20, slots(), 1)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
});

test('warm VMs start only within the room left and the free host slots, keeping the reserve free', () => {
  // The org's cap and the spawn cap left room for one.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 1, new Map([[L4, 10]]), 1)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
  // Three free slots, one kept free: two.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, new Map([[L4, 3]]), 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  // The reserve only: none.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, new Map([[L4, 1]]), 1)).toEqual([]);
  // Pools of one label share its slots, in order; another label has its own.
  const L2 = 'platinum-2vcpu-ubuntu-2404';
  const slots = new Map([[L4, 3], [L2, 1]]);
  expect(planWarm([w('a', 2, 0, 0), w('b', 2, 0, 0), w('c', 1, 0, 0, L2)], new Map(), 20, slots, 0)).toEqual([
    { pool: 'a', label: L4, n: 2 }, { pool: 'b', label: L4, n: 1 }, { pool: 'c', label: L2, n: 1 },
  ]);
  expect(slots.get(L4)).toBe(0);
});
