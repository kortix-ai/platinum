// The demand arithmetic: how many runner VMs a pass starts, within the org's
// cap and the process's spawn cap, oldest waiting job first. And the one
// verdict a debug hold changes. And the warm pool's arithmetic: its targets,
// the room it gets, and the idle TTL of its VMs.

import { test, expect } from 'bun:test';
import { COMPLETION_GRACE_MS, IDLE_TTL_MS, MAX_VM_MS, endState, nextOrgOfPass, planSpawns, planWarm, surplusOf, verdict, type Demand, type WarmWant } from './vm';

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

test('the org cap and the spawn cap bound the total, dealt round the pools oldest first', () => {
  const demand = [d('a/new', 5, 0, 200), d('a/old', 5, 0, 100)];
  // 18 of 20 live: room for 2, one each, the longest-waiting pool first.
  expect(planSpawns(demand, 18, 16, 20)).toEqual([
    { pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 1 },
    { pool: 'a/new', label: 'platinum-2vcpu-ubuntu-2404', n: 1 },
  ]);
  // Room for 1: the longest-waiting pool.
  expect(planSpawns(demand, 19, 16, 20)).toEqual([{ pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 1 }]);
  // The process's spawn room is the tighter bound.
  expect(planSpawns(demand, 0, 7, 20)).toEqual([
    { pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 4 },
    { pool: 'a/new', label: 'platinum-2vcpu-ubuntu-2404', n: 3 },
  ]);
  // A pool short of only a few gets those; the rest of the room goes on round the others.
  expect(planSpawns([d('a/old', 1, 0, 100), d('a/new', 9, 0, 200)], 0, 7, 20)).toEqual([
    { pool: 'a/old', label: 'platinum-2vcpu-ubuntu-2404', n: 1 },
    { pool: 'a/new', label: 'platinum-2vcpu-ubuntu-2404', n: 6 },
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
const L2 = 'platinum-2vcpu-ubuntu-2404';
const Z4 = { vcpu: 4, ramMb: 16_384 }, Z2 = { vcpu: 2, ramMb: 8_192 };
const w = (pool: string, want: number, queued: number, unbound: number, label = L4): WarmWant =>
  ({ pool, label, size: label === L2 ? Z2 : Z4, want, queued, unbound });
/** Hosts of 16 vCPU and 64 GB with this many vCPUs (and their share of RAM) left. */
const hosts = (...left: number[]) => left.map((vcpu) => ({ vcpu, ramMb: vcpu * 4_096 }));

test('warm VMs fill each pool\'s target on top of its queued jobs, after the queued jobs\' own spawns', () => {
  const free = hosts(40);
  expect(planWarm([w('a', 2, 0, 0)], new Map(), 20, free, [], 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  // Two queued jobs, one VM already: the queued jobs' plan starts one, the warm pool adds its 2.
  expect(planWarm([w('a', 2, 2, 1)], new Map([['a', 1]]), 20, free, [Z4], 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  // Already full.
  expect(planWarm([w('a', 2, 0, 2)], new Map(), 20, free, [], 1)).toEqual([]);
  // A job took a warm VM (it is busy, no longer unbound): one refill.
  expect(planWarm([w('a', 2, 0, 1)], new Map(), 20, free, [], 1)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
});

test('warm VMs start only within the room left and the hosts\' room, keeping the reserve free', () => {
  // The org's cap and the spawn cap left room for one.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 1, hosts(40), [], 1)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
  // Room for three, one kept free: two. For the reserve only: none.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, hosts(12), [], 1)).toEqual([{ pool: 'a', label: L4, n: 2 }]);
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, hosts(4), [], 1)).toEqual([]);
  // Eight vCPUs left on four hosts take no 4-vCPU VM, and RAM runs out as CPU does.
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, hosts(2, 2, 2, 2), [], 0)).toEqual([]);
  expect(planWarm([w('a', 3, 0, 0)], new Map(), 20, [{ vcpu: 16, ramMb: 20_000 }], [], 0)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
});

test('labels share one budget: what one takes, queued or warm, is gone for the others', () => {
  // Eight vCPUs: two 4-vCPU VMs, or one and two 2-vCPU ones, never both.
  expect(planWarm([w('a', 1, 0, 0), w('b', 4, 0, 0, L2)], new Map(), 20, hosts(8), [], 0)).toEqual([
    { pool: 'a', label: L4, n: 1 }, { pool: 'b', label: L2, n: 2 },
  ]);
  // A queued 4-vCPU job's VM takes its half before the 2-vCPU label counts its slots.
  expect(planWarm([w('b', 4, 0, 0, L2)], new Map(), 20, hosts(8), [Z4], 0)).toEqual([{ pool: 'b', label: L2, n: 2 }]);
  // The reserve is for each size started: after a 4-vCPU VM, a 2-vCPU one may not take the room kept for the next.
  expect(planWarm([w('a', 1, 0, 0), w('b', 4, 0, 0, L2)], new Map(), 20, hosts(8), [], 1)).toEqual([{ pool: 'a', label: L4, n: 1 }]);
  // The VMs on their way do not all fit: jobs wait for room, and nothing warm starts.
  expect(planWarm([w('b', 1, 0, 0, L2)], new Map(), 20, hosts(6), [Z4, Z4], 0)).toEqual([]);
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

test('under a tight spawn room no pool starves another (2026-12-06: 59 2-vCPU jobs waited 20 min behind one 4-vCPU job)', () => {
  // Five spawns a minute; the 4-vCPU pool's oldest job is older and its demand never runs out.
  const demand = [d('o/2vcpu', 59, 0, 200), d('o/4vcpu', 40, 0, 100, 'platinum-4vcpu-ubuntu-2404')];
  const plan = planSpawns(demand, 21, 5, 70);
  expect(plan.reduce((n, p) => n + p.n, 0)).toBe(5);
  expect(plan.find((p) => p.pool === 'o/2vcpu')?.n ?? 0).toBeGreaterThan(0);
  expect(plan[0]!.pool).toBe('o/4vcpu');   // the longest-waiting pool still goes first
});

test('a -priority pool is served first and in full, however new its jobs (2026-12-06: a prod deploy waited 5 min, its host roll 15, behind 90-odd CI jobs)', () => {
  const ci = d('o/ci', 94, 0, 100, 'platinum-4vcpu-ubuntu-2404');
  const rel = { ...d('o/rel', 2, 0, 900, 'platinum-4vcpu-ubuntu-2404-priority'), priority: true };
  expect(planSpawns([ci, rel], 40, 5, 70)).toEqual([
    { pool: 'o/rel', label: 'platinum-4vcpu-ubuntu-2404-priority', n: 2 },
    { pool: 'o/ci', label: 'platinum-4vcpu-ubuntu-2404', n: 3 },
  ]);
  // Room for one: the priority job gets it.
  expect(planSpawns([ci, rel], 40, 1, 70)).toEqual([{ pool: 'o/rel', label: 'platinum-4vcpu-ubuntu-2404-priority', n: 1 }]);
  // Covered priority demand takes nothing.
  expect(planSpawns([ci, { ...rel, unbound: 2 }], 40, 5, 70)).toEqual([{ pool: 'o/ci', label: 'platinum-4vcpu-ubuntu-2404', n: 5 }]);
});
