import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';

// THE 2026-08-20 DOUBLE START.
//
// reconcileStuckTransitions reverts a row that is 'starting' with no start
// command in existence. The predicate is sound — that really is what a dead
// enqueue looks like (the 2026-08-12 read-only-backend 503) — but it was read at
// a single instant, and EVERY healthy start passes through exactly that state:
// the row is claimed 'starting' at the top of the route and the command is
// enqueued at the bottom, after scheduling, capacity reservation and the
// secret-policy checks.
//
// Sampling that gap reverts a start that is merely in flight. The client's retry
// then passes the claim — the row is 'stopped' again — and enqueues a SECOND
// sandbox.start, while the first request is still running. Two commands, two
// cloud-hypervisors on one jailDir:
//
//   21:41:10  POST /start → 'starting'
//   21:41:10  reconciler: latest lifecycle cmd is the DONE stop → 'stopped'
//   21:41:10  retry passes the claim → cmd_01M0GHXVEA… AND cmd_01M0GHXVK6…
//   21:41:10  pid 2173483 dies → "CH died unexpectedly" + failed-start
//   21:42:07  pid 2173421 reaped by sweepOrphanCH as untracked
//
// MEASURED: 21 reverts in the 7 days to 2026-08-20 (~3/day) against 44
// sweepOrphanCH "not tracked" kills in 14 days — the same rate.
//
// The fix requires the absence to PERSIST. These tests are source-contract
// because the branch lives inside a DB-driven pass; each one fails if the grace
// window is removed or moved after the UPDATE it guards.

const SRC = readFileSync(new URL('./reconciler.ts', import.meta.url), 'utf8');

function stuckTransitionsBody(): string {
  const i = SRC.indexOf('export async function reconcileStuckTransitions');
  expect(i, 'reconcileStuckTransitions not found').toBeGreaterThan(-1);
  const j = SRC.indexOf('\n}\n', i);
  expect(j).toBeGreaterThan(i);
  return SRC.slice(i, j);
}

// The branch, from its gate to its own closing brace at the loop's indent.
function noStartCmdBranch(): string {
  const fn = stuckTransitionsBody();
  const gate = fn.indexOf('!START_OPS.has(row.cmd_op)');
  expect(gate, 'the START_OPS gate is gone').toBeGreaterThan(-1);
  const rest = fn.slice(gate);
  const end = rest.indexOf('\n    }\n');
  expect(end, 'the gate branch has no closing brace').toBeGreaterThan(-1);
  return rest.slice(0, end);
}

describe('a start in flight is not a start that died', () => {
  test('the grace window is a real duration — zero restores the double start', () => {
    const m = SRC.match(/const NO_START_CMD_GRACE_MS = ([\d_]+);/);
    expect(m, 'NO_START_CMD_GRACE_MS is gone — the revert is instant again').toBeTruthy();
    const ms = Number(m![1]!.replace(/_/g, ''));
    // The claim→enqueue path does scheduling, capacity reservation and a
    // per-org advisory lock that serialises same-org creates at ~355 ms each.
    // Anything under half a minute is inside the noise it exists to clear.
    expect(ms, 'a grace window under 30s does not clear a burst of same-org starts').toBeGreaterThanOrEqual(30_000);
    // …and not so long that a genuinely stranded row sits unusable. The 08-12
    // row must still converge, just later.
    expect(ms, 'a stranded row must still converge promptly').toBeLessThanOrEqual(300_000);
  });

  test('the first sighting records a time and returns — it never reverts', () => {
    const branch = noStartCmdBranch();
    const record = branch.indexOf('noStartCmdSince.set(id');
    const update = branch.indexOf("state='stopped'");
    expect(record, 'the branch does not record when it first saw the absence').toBeGreaterThan(-1);
    expect(update, 'the branch no longer reverts at all — the 08-12 row would strand').toBeGreaterThan(-1);
    expect(record, 'the first sighting must be recorded BEFORE any revert').toBeLessThan(update);
  });

  test('inside the window the branch continues instead of reverting', () => {
    const branch = noStartCmdBranch();
    const wait = branch.indexOf('NO_START_CMD_GRACE_MS');
    const update = branch.indexOf("state='stopped'");
    expect(wait, 'the branch does not consult the grace window').toBeGreaterThan(-1);
    expect(wait, 'the grace window is checked AFTER the revert — it guards nothing').toBeLessThan(update);
    // The guard must be an early exit, not a log.
    expect(branch.slice(wait, update)).toContain('continue');
  });

  test('the timer is forgotten when the row leaves the condition', () => {
    const fn = stuckTransitionsBody();
    expect(fn, 'nothing records which rows were seen this pass').toContain('sawNoStartCmd');
    expect(fn, 'the grace map is never pruned — a stale start time survives into a later pass')
      .toContain('noStartCmdSince.delete(id)');
    // Pruning has to run over the whole map, not only the row in hand: a row
    // that left 'starting' entirely never comes back through the loop.
    expect(fn).toContain('noStartCmdSince.keys()');
  });
});
