// Fence for the stuck in-place-restore fix (2026-06-14). POST /:id/restore sets
// state='resuming' and enqueues op='sandbox.restore', which was NOT a tracked
// lifecycle op. So a restore whose completion stateUpdate was lost left the row
// stuck 'resuming' forever — OR, if the sandbox had an older 'done' lifecycle
// cmd, reconcileStuckTransitions mis-reaped it down the guest-dead path to
// failed-start AND enqueued sandbox.delete, DESTROYING the intact rootfs +
// snapshot. A failed in-place restore must instead revert to 'stopped' (data
// intact, retryable). reconcileHostCapacity reconciles capacity from row state.
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(import.meta.dir, 'reconciler.ts'), 'utf8');

test("'sandbox.restore' is a tracked lifecycle op (stuck restores are reaped)", () => {
  expect(/LIFECYCLE_OPS_SQL = sql`\([^)]*'sandbox\.restore'[^)]*\)`/.test(SRC),
    "LIFECYCLE_OPS_SQL must include 'sandbox.restore'").toBe(true);
});

test('the stuck-transition reaper reads the driving op (cmd_op) to branch on restore', () => {
  const select = SRC.slice(SRC.indexOf('export async function selectStuckTransitionRows'), SRC.indexOf('\n}', SRC.indexOf('export async function selectStuckTransitionRows')));
  const reconcile = SRC.slice(SRC.indexOf('async function reconcileStuckTransitions'), SRC.indexOf('\n}', SRC.indexOf('async function reconcileStuckTransitions')));
  expect(/op AS cmd_op/.test(select), 'production selection must SELECT l.op AS cmd_op').toBe(true);
  expect(reconcile.includes("row.cmd_op === 'sandbox.restore'"),
    'reaper must branch on the restore op').toBe(true);
});

test('a stuck restore reverts to stopped and is NEVER deleted/failed-started', () => {
  const i = SRC.indexOf('async function reconcileStuckTransitions');
  const fn = SRC.slice(i, SRC.indexOf('\n}', i));
  // Every restore branch must (a) set state='stopped' and (b) not destroy data.
  let idx = fn.indexOf("row.cmd_op === 'sandbox.restore'");
  expect(idx, 'at least one restore branch must exist').toBeGreaterThan(-1);
  let branches = 0;
  while (idx !== -1) {
    // Bound the slice to THIS branch (ends at `continue;` or the next `} else {`)
    // so we don't read into the sibling failed-start branch. Then strip //
    // comments so words like "failed-start+delete" in a comment don't trip us.
    const ends = ['continue;', '} else {'].map(s => fn.indexOf(s, idx)).filter(x => x !== -1);
    const end = ends.length ? Math.min(...ends) : idx + 600;
    const code = fn.slice(idx, end).split('\n')
      .filter(l => !l.trim().startsWith('//')).join('\n');
    expect(/state='stopped'/.test(code), 'restore branch must revert to stopped').toBe(true);
    expect(code.includes("'sandbox.delete'"),
      'restore branch must NOT enqueue sandbox.delete (would destroy intact data)').toBe(false);
    expect(/state='failed-start'/.test(code),
      'restore branch must NOT mark failed-start (a transient/lost restore is retryable)').toBe(false);
    branches++;
    idx = fn.indexOf("row.cmd_op === 'sandbox.restore'", idx + 1);
  }
  // Both the failed-cmd path and the guest-dead ping path must be covered.
  expect(branches).toBeGreaterThanOrEqual(2);
});
