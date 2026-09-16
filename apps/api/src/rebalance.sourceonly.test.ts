// A host cordoned for disk_pressure may GIVE sandboxes and never receive them.
// Prod 2026-09-16: node-5 crossed the 90% cordon and, excluded from both ends,
// the rebalancer went idle while it kept filling; an operator drain did the job.
import { test, expect } from 'bun:test';
import { planRebalance } from './rebalance';

const H = (id: string, diskPct: number, sourceOnly = false) => ({ id, publicIp: id, family: 'amd-siena-eu-west', region: 'eu-west', diskPct, sourceOnly });

test('a disk-cordoned host is chosen as the source', () => {
  const plan = planRebalance([H('node1', 71), H('node5', 92, true), H('node4', 80), H('node6', 70)]);
  expect(plan.move).toBe(true);
  if (plan.move) { expect(plan.source.id).toBe('node5'); expect(plan.target.id).toBe('node6'); }
});

test('a disk-cordoned host is never the target, even when it is the emptiest', () => {
  // Contrived: the cordoned host reports the lowest disk (a stale sample). The
  // next-emptiest uncordoned host receives instead.
  const plan = planRebalance([H('node4', 88), H('node5', 60, true), H('node6', 70)]);
  expect(plan.move).toBe(true);
  if (plan.move) { expect(plan.target.id).toBe('node6'); expect(plan.source.id).toBe('node4'); }
});

test('with no uncordoned receiver there is no move', () => {
  const plan = planRebalance([H('node5', 92, true), H('node4', 91, true)]);
  expect(plan.move).toBe(false);
  if (!plan.move) expect(plan.reason).toContain('no uncordoned host can receive');
});
