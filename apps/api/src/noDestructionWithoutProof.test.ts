// Source guards for "automation may free resources on suspicion, but may only
// destroy data on proof" — the 2026-08-13 generalisation of #606.
//
// The behavioural file (noDestructionWithoutProof.int.test.ts) replays the
// 2026-08-12 deletion against the predicates. These guards pin the places in the
// shipped source where the destruction actually happens, because every one of
// them is a single clause that can be restored by an editor who thinks it is
// tidying up: a `deleted_at = NOW()`, an unconditional `sandbox.delete`, an
// `os.RemoveAll`. Each test names the mutant it kills.
//
// Comments are stripped before matching everywhere it matters: the fixes' own
// prose describes the deletes they prevent, and a guard that reads prose instead
// of code measures the wrong thing.

import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { START_OPS, neverHeldData } from './reconciler';
import { policyFor } from './hostCommandPolicy';

const HERE = import.meta.dir;
const HOST_AGENT = join(HERE, '../../../hosts/host-agent/cmd/host-agent');

/** Strip // line comments and /* *\/ blocks so guards match code, not prose. */
// Block comments are stripped only where they start a line: a `/*` inside a
// string (a route glob such as '/:id/*') is not a comment opener.
function stripped(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/(^|\n)[ \t]*\/\*[\s\S]*?\*\//g, '$1')
    .split('\n').map(l => l.replace(/(^|\s)\/\/.*$/, '$1')).join('\n');
}
const RECONCILER = stripped(join(HERE, 'reconciler.ts'));
const HOSTS_API = stripped(join(HERE, 'api/hosts.ts'));

/** Body of a named function/const in the stripped source, to the next top-level `\n}`. */
// Slice to the function's REAL end (its closing brace back at column 0), never a
// fixed byte span. A span silently truncates the moment the function grows — the
// 9000 this used to pass already cut a 14 kB reconcileStuckTransitions short, so
// every "not.toContain" below was passing partly on absence-by-truncation.
function bodyOf(src: string, needle: string): string {
  const i = src.indexOf(needle);
  expect(i, `${needle} not found`).toBeGreaterThan(-1);
  const j = src.indexOf('\n}\n', i);
  expect(j, `${needle} has no closing brace at column 0`).toBeGreaterThan(i);
  return src.slice(i, j);
}

describe('the stuck-starting predicate', () => {
  test('a stop can never be a start (mutant: put sandbox.stop back in START_OPS)', () => {
    expect(START_OPS.has('sandbox.stop')).toBe(false);
    // …and the set is not simply empty, which would revert EVERY transitional row.
    for (const op of ['sandbox.start', 'sandbox.resume', 'sandbox.restore', 'sandbox.resize_boot', 'sandbox.clone']) {
      expect(START_OPS.has(op), `${op} must still be able to explain 'starting'`).toBe(true);
    }
  });

  test('the START_OPS gate runs BEFORE the ping and before the failed-cmd reap', () => {
    // Mutant: move the gate below the destructive branches, where it can no
    // longer stop them. It has to be the FIRST thing the loop decides.
    const selector = bodyOf(RECONCILER, 'export function shouldRevertStartWithoutCommand');
    const fn = bodyOf(RECONCILER, 'export async function reconcileStuckTransitions');
    const gate = selector.indexOf('!START_OPS.has(String(row.cmd_op))');
    const revert = fn.indexOf('await revertStaleStartWithoutCommand(row)');
    const failedReap = fn.indexOf("row.cmd_status !== 'done'");
    const ping = fn.indexOf('pingInvm(');
    expect(gate, 'the driving cmd must be checked against START_OPS').toBeGreaterThan(-1);
    expect(revert, 'the reconciler must run the no-start-command revert').toBeGreaterThan(-1);
    expect(revert).toBeLessThan(failedReap);
    expect(revert).toBeLessThan(ping);
  });

  test('a start still in hand-off is skipped before the failed-cmd reap and the ping', () => {
    // Mutant: drop the skip, or move it below the destructive branches. A fresh
    // claim then gets pinged before its VM exists and is failed-start; the host
    // reaps the VM it just booted as stale (17 prod starts, 2026-09-25).
    const fn = bodyOf(RECONCILER, 'export async function reconcileStuckTransitions');
    const revert = fn.indexOf('await revertStaleStartWithoutCommand(row)');
    const handOff = fn.indexOf('startInHandOff(row)');
    expect(handOff, 'the reconciler must skip a start in hand-off').toBeGreaterThan(-1);
    expect(handOff).toBeGreaterThan(revert);
    expect(handOff).toBeLessThan(fn.indexOf("row.cmd_status !== 'done'"));
    expect(handOff).toBeLessThan(fn.indexOf('pingInvm('));
  });

  test('the gate reverts to stopped — it does not mark failed-start or delete', () => {
    // Mutant: converge the no-start-command case to 'failed-start' instead. That
    // reads as a tidy-up and re-arms the 24 h TTL plus the host's stale reap.
    const branch = bodyOf(RECONCILER, 'export async function revertStaleStartWithoutCommand');
    expect(branch).toContain("state='stopped'");
    expect(branch).not.toContain('failed-start');
    expect(branch).not.toContain('sandbox.delete');
    expect(branch).not.toContain('deleted_at');
  });
});

describe('destruction is proof-gated', () => {
  test('the TS proof needs all four columns (mutant: drop any conjunct)', () => {
    expect(neverHeldData({})).toBe(true);
    for (const col of ['started_at', 'backup_s3_key', 'archive_s3_key', 'snap_refs_rootfs_key']) {
      expect(neverHeldData({ [col]: 'x' } as any), `${col} alone must block destruction`).toBe(false);
    }
  });

  test('reconcileStuckTransitions only sends sandbox.delete through the proof gate', () => {
    // Mutant: inline an enqueueHostCommand({op:'sandbox.delete'}) back into
    // either terminal branch, bypassing releaseAndMaybeReap.
    const fn = bodyOf(RECONCILER, 'export async function reconcileStuckTransitions');
    const helper = fn.indexOf('const releaseAndMaybeReap');
    expect(helper).toBeGreaterThan(-1);
    expect(fn.slice(helper, helper + 700)).toContain('neverHeldData(row)');
    // Exactly one sandbox.delete enqueue in the whole function: the gated one.
    const deletes = fn.split("op: 'sandbox.delete'").length - 1;
    expect(deletes, 'every sandbox.delete in this pass must go through releaseAndMaybeReap').toBe(1);
  });

  test('reconcileProvisioningRows no longer tombstones (mutant: restore deleted_at = NOW())', () => {
    // 46 sandboxes died here in a week, 16/16 of them force-failed by our own
    // visibility timer rather than by any host.
    const fn = bodyOf(RECONCILER, 'async function reconcileProvisioningRows');
    expect(fn).not.toContain('deleted_at = NOW()');
    expect(fn).toContain('neverHeldData(row)');
    expect(fn, 'the pass must still release the capacity it marks').toContain('releaseCapacity(');
  });

  test('the host-loss stale-backup branch no longer tombstones either', () => {
    // The sibling #606 missed. Mutant: re-add deleted_at = NOW() to the UPDATE.
    // Anchored on the message the branch writes, not on the mark PREFIX of the
    // same words in RECOVERABLE_MARKS_SQL.
    const i = RECONCILER.indexOf('backup too stale to restore (last completed');
    expect(i).toBeGreaterThan(-1);
    const update = RECONCILER.slice(RECONCILER.lastIndexOf('UPDATE', i), RECONCILER.indexOf('RETURNING id', i));
    expect(update).not.toContain('deleted_at = NOW()');
    expect(update, 'still marks, so the capacity comes back').toContain("state = 'failed-start'");
  });

  test('the exhausted-restore terminal keeps the backup addressable', () => {
    const i = RECONCILER.indexOf('restore_from_backup exhausted');
    expect(i).toBeGreaterThan(-1);
    const block = RECONCILER.slice(i, i + 900);
    expect(block).not.toContain('deletedAt: new Date()');
  });

  test('the exhausted-cold-boot terminal only tombstones a row that proves it is empty', () => {
    const i = RECONCILER.indexOf('cold-boot exhausted');
    expect(i).toBeGreaterThan(-1);
    const block = RECONCILER.slice(i, i + 700);
    expect(block).toContain('neverHeldData(row)');
  });
});

describe('the amplifier: failed-start retention', () => {
  test('the 24 h TTL is gated on the proof (mutant: drop NEVER_HELD_DATA_SQL from the DELETE)', () => {
    // Without this gate every non-destructive mark above is a deletion on a
    // one-day delay: the row is hard-deleted, so no walk-back can find it and
    // reapDisk's keep-set no longer holds the id.
    const i = RECONCILER.indexOf('const reapedFailedStart');
    expect(i).toBeGreaterThan(-1);
    const stmt = RECONCILER.slice(i, RECONCILER.indexOf('RETURNING id', i));
    expect(stmt).toContain('NEVER_HELD_DATA_SQL');
  });

  test('what is retained is bounded by BOTH age and count, and says so out loud', () => {
    // Requirement 5: #606 shipped a leak-for-safety trade that review caught.
    // The bound is two clauses and a warn; all three have to be here.
    const i = RECONCILER.indexOf('const reapedWithData');
    expect(i).toBeGreaterThan(-1);
    const stmt = RECONCILER.slice(i, i + 1800);
    expect(stmt, 'age arm').toContain('FAILED_START_KEEP_DAYS');
    expect(stmt, 'count arm').toContain('FAILED_START_KEEP_MAX');
    expect(stmt, 'oldest first, so the bound cannot drop the freshest recoveries').toContain('ORDER BY');
    expect(RECONCILER, 'exhaustion must be visible BEFORE it destroys anything').toContain('RETENTION PRESSURE');
  });

  test('the bound is a constant, not an env knob', () => {
    const decl = RECONCILER.slice(RECONCILER.indexOf('const FAILED_START_KEEP_DAYS'), RECONCILER.indexOf('const FAILED_START_KEEP_DAYS') + 200);
    expect(decl).not.toContain('process.env');
  });
});

describe('the walk-back', () => {
  test('restorePhantomReaped matches a SHARED mark list, not one reaper string', () => {
    // The audit's finding: #606's host-loss mark matched NOTHING here, so rows
    // it deliberately spared had no automatic recovery at all.
    const fn = bodyOf(RECONCILER, 'export async function restorePhantomReaped');
    // The `${...}` form on purpose: stripped() removes // comments but not the
    // SQL `--` ones, and a bare name match was satisfied by the comment that
    // explains the interpolation while the interpolation itself was gone.
    expect(fn).toContain('${RECOVERABLE_MARKS_SQL}');
    expect(fn, 'the single-string gate is what left #606\'s rows unrecoverable')
      .not.toContain("s.error_message LIKE 'reaped:");
    const marks = RECONCILER.slice(RECONCILER.indexOf('const RECOVERABLE_MARKS_SQL'), RECONCILER.indexOf('const RECOVERABLE_MARKS_SQL') + 500);
    expect(marks).toContain('reaped: VM not in host ownedSandboxes%');
    expect(marks).toContain('host hardware unreachable%');
  });

  test('every retained row stays addressable: /restore-from-backup only refuses tombstones', () => {
    // This is the operator's lever for rows older than the 60-min auto window.
    // It 404s on deletedAt — which is precisely why not stamping it is what
    // makes retention mean something.
    const sbx = stripped(join(HERE, 'api/sandboxes.ts'));
    const i = sbx.indexOf("'/:id/restore-from-backup'");
    expect(i).toBeGreaterThan(-1);
    expect(sbx.slice(i, i + 400)).toContain('sbx.deletedAt');
  });
});

describe('the host side', () => {
  test('a stale reap kills the VM but does NOT remove the jail dir', () => {
    // THE FINDING THAT INVALIDATED #606. `stale` is owned − live, and the CP
    // computes live as state NOT IN ('deleted','failed-start') — so every row
    // the CP MARKS arrives at reapStaleVM, which used to os.RemoveAll the
    // jaildir. Mutant: put that line back "to stop leaking disk".
    const main = stripped(join(HOST_AGENT, 'main.go'));
    const fn = bodyOf(main, 'func reapStaleVM(');
    expect(fn, 'reapStaleVM must not delete the customer disk').not.toMatch(/os\.Remove|removeJail|trash\w*Jail/);
    // endVM takes the process, the TAP, the IP and the GPUs, and the files as well unless
    // its second argument, keepDisk, says no. Mutant: endVM(sandboxID, false, …).
    expect(fn.match(/\bendVM\w*\([^,]*,[^,]*,/g)).toEqual(['endVM(sandboxID, true,']);
    const end = stripped(join(HOST_AGENT, 'vm_end.go'));
    expect(bodyOf(end, 'func (e *endingVM) pass('), 'the resource half stays: process, TAP, IP, GPUs').toContain('teardownTAP');
    // On its way down keepDisk stays what the caller said, and is asked wherever the
    // files could go. Mutant: take one `if !keepDisk` away, or have the follower of a VM
    // that ended late settle(false, …).
    expect(end).not.toMatch(/keepDisk\s*:?=[^=]/);
    expect([...end.matchAll(/(?<!func )\bendVM\w*\([^,]*,([^,]*),/g)].map(m => m[1]!.trim())).toEqual(['keepDisk', 'keepDisk', 'keepDisk']);
    expect(end.match(/\.settle\(\w+/g)).toEqual(['.settle(keepDisk', '.settle(true']);
    expect([...end.matchAll(/\n\s*(.*)\n.*\.removeJail\(/g)].map(m => m[1])).toEqual(['if !keepDisk {', 'if !keepDisk {']);
    expect(end.replace(bodyOf(end, 'func (e *endingVM) removeJail('), ''), 'nothing else removes them').not.toMatch(/os\.RemoveAll|trash\w*Jail/);
    // reapDisk is still the path that DOES delete, and it is CP-proof-carrying.
    // The beat moves the jaildir out of vms/; the delete itself runs off the beat.
    expect(main).toContain('resp.ReapDisk');
    const reap = main.slice(main.indexOf('resp.ReapDisk'), main.indexOf('resp.ReapDisk') + 900);
    expect(reap).toContain('trashJailDir(');
    expect(reap).not.toContain('os.RemoveAll(dir)');
    const trash = stripped(join(HOST_AGENT, 'jail_trash.go'));
    const sweep = trash.slice(trash.indexOf('func sweepJailTrash'));
    expect(sweep).toContain('os.RemoveAll');
    expect(sweep, 'only tombstones the reaper wrote are deleted').toContain('jailTombstoneRe');
  });

  test('the phantom reaper reads ids case-insensitively, like the stale set', () => {
    // A sanitiser that changes what its input MEANS: a lowercase-suffix id the
    // host DOES report was stripped, then read as "not owned" → live VM reaped.
    const i = HOSTS_API.indexOf('let phantoms');
    expect(i).toBeGreaterThan(-1);
    const block = HOSTS_API.slice(i).split('await db.execute(')[0]!; // up to its query, however long
    expect(block).toContain('/^sbx_[A-Za-z0-9_-]+$/');
    expect(block).not.toContain('/^sbx_[A-Z0-9]+$/');
  });
});

describe('the spawn deadline, re-derived from measurement', () => {
  test('the flat floor clears the slowest SUCCESSFUL spawn we have measured', () => {
    // Measured 2026-08-13 against 14 days of prod host_commands: sandbox.create
    // ran 1197 done with p50 4.0 s, p90 83.3 s, p99 746.4 s and a maximum of
    // 1987.1 s; restore_clone ran 12 done, p50 352.5 s, max 865.1 s. The old
    // flat 180 s was 11x below a duration we have repeatedly measured
    // SUCCEEDING, and everything it cut was force-failed by us and then read
    // downstream as a host failure.
    const MEASURED_WORST_SUCCESS_S = 1987;
    for (const op of ['sandbox.create', 'sandbox.restore_clone']) {
      expect(policyFor(op).visibilityTimeoutS, `${op} floor`).toBeGreaterThan(MEASURED_WORST_SUCCESS_S);
    }
  });

  test('the size-derived budget still floors on that value, so no spawn is below it', () => {
    // Mutant: raise the table value but leave spawnVisibilityTimeoutS flooring
    // on a stale constant, which would put CAS-sized small templates back under
    // the old line.
    const { spawnVisibilityTimeoutS } = require('./hostCommandPolicy');
    expect(spawnVisibilityTimeoutS(1)).toBe(policyFor('sandbox.create').visibilityTimeoutS);
    // and a big template still gets more than the floor, not exactly it.
    expect(spawnVisibilityTimeoutS(20 * 1024 ** 3)).toBeGreaterThan(policyFor('sandbox.create').visibilityTimeoutS);
  });
});
