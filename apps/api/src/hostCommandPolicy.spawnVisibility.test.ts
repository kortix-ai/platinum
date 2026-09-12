// The spawn deadline must cover BOTH arms of the spawn enqueue.
//
// THE BUG THIS FENCES (prod 2026-08-09 → 2026-08-12): api/sandboxes.ts computes
// a size-derived visibility timeout for a chunked template and it was gated on
// `!useRestore`, so only the cold-boot arm got it. sandbox.restore_clone kept the
// op table's flat 180 s and failed 35 times in a row — 0 successes over four days
// — every one reaped with "[reconcile: in_progress past visibility_timeout,
// host-agent crash?]" at 180-203 s. The host had not crashed: node-1's journal
// shows those same clones completing at 112 / 155 / 352 / 471 / 503 / 509 / 512 s
// and reporting `running`. By then reconcileProvisioningRows had stamped
// deleted_at and enqueued sandbox.delete, and the late completion was dropped by
// the origCmd.finishedAt duplicate guard — so a healthy VM was built and binned.
//
// sandbox.create for the SAME template ran 5/7 in the same window (and 293/298
// fleet-wide for every size-derived deadline) on a 4156 s
// deadline from the same formula. The asymmetry WAS the bug, so the tests assert
// the symmetry rather than a magic number: same template ⇒ same deadline, on both
// ops, and the source guard fails if the branch that split them ever comes back.
//
// Run: cd apps/api && bun test src/hostCommandPolicy.spawnVisibility.test.ts
import { test, expect, describe } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  spawnVisibilityTimeoutS,
  SPAWN_MATERIALIZE_BYTES_PER_S,
  SPAWN_STARTUP_HEADROOM_S,
  policyFor,
} from './hostCommandPolicy';

const GIB = 1024 * 1024 * 1024;
const SANDBOXES_TS = join(import.meta.dir, 'api', 'sandboxes.ts');

/** Strip `//` comment lines before matching. A fix's own comment names the thing
 *  it replaced, so an un-stripped source guard passes on the explanation instead
 *  of on the code. */
function strippedSrc(path: string): string {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('//'))
    .join('\n');
}

// ── the incident, as numbers ────────────────────────────────────────────────
//
// tpl_01KZQFF8GS807RS0GEZWE99WFK: total_size_bytes = 21474836480 (20 GiB CAS),
// disk_gb = 50, ram_mb = 16384. Every restore_clone of it failed; every
// sandbox.create of it succeeded.
const INCIDENT_TEMPLATE_BYTES = 20 * GIB;
/** restoreClone TOTAL=…ms from the host journals. The split is the whole point:
 *  the flat 180 s deadline, and nothing about the clone itself, is what decided
 *  which of these became a customer's sandbox and which became a delete.
 *
 *  Do NOT merge these lists. An earlier draft of this test asserted that every
 *  observed clone blew the 180 s deadline; 112 s and 155 s do not, and they are
 *  the tail of the 6 restore_clones that last SUCCEEDED (2026-08-09, max
 *  finished_at-picked_at = 155 s). Claiming otherwise reads the incident as
 *  "clones got slow" when the record says "clones got slower than one constant". */
const CLONES_UNDER_THE_FLAT_DEADLINE_MS = [112696, 154948];
const CLONES_REAPED_AS_A_CRASH_MS = [352465, 471004, 502571, 508658, 512397];

describe('the deadline the incident needed', () => {
  test('covers every clone that was reaped as a crash', () => {
    const budgetS = spawnVisibilityTimeoutS(INCIDENT_TEMPLATE_BYTES)!;
    for (const ms of [...CLONES_REAPED_AS_A_CRASH_MS, ...CLONES_UNDER_THE_FLAT_DEADLINE_MS]) {
      expect(budgetS).toBeGreaterThan(ms / 1000);
    }
  });

  test('the flat table value split them — that constant WAS the outage', () => {
    // 180 is written here as a HISTORICAL FACT, not read from the live table.
    // It used to be read live, and on 2026-08-13 the table value moved to 2400
    // (re-derived from the measured 1987 s worst SUCCESSFUL create) — at which
    // point this test began asserting that a 352 s clone exceeded 2400 s and
    // failed. A guard whose premise expired, which is the exact class the move
    // was made to close. The claim being pinned is about the constant that was
    // live during the incident.
    const THE_FLAT_DEADLINE_THAT_SPLIT_THEM_S = 180;
    for (const ms of CLONES_REAPED_AS_A_CRASH_MS) {
      expect(ms / 1000).toBeGreaterThan(THE_FLAT_DEADLINE_THAT_SPLIT_THEM_S);
    }
    for (const ms of CLONES_UNDER_THE_FLAT_DEADLINE_MS) {
      expect(ms / 1000).toBeLessThan(THE_FLAT_DEADLINE_THAT_SPLIT_THEM_S);
    }
    // And the floor a CAS-less template still gets must now clear all of them,
    // so the same split cannot be re-created by a template without a manifest.
    const flat = policyFor('sandbox.restore_clone').visibilityTimeoutS;
    for (const ms of CLONES_REAPED_AS_A_CRASH_MS) {
      expect(flat, 'the flat floor must now cover the clones it used to reap').toBeGreaterThan(ms / 1000);
    }
  });

  test('lands on 4156 s — the number sandbox.create was already surviving on', () => {
    expect(spawnVisibilityTimeoutS(INCIDENT_TEMPLATE_BYTES)).toBe(4156);
  });
});

describe('the formula', () => {
  test('60 s headroom + 5 MiB/s, floored at the create table value', () => {
    const floor = policyFor('sandbox.create').visibilityTimeoutS;
    for (const gib of [1, 4, 8, 16, 20, 50, 100]) {
      const bytes = gib * GIB;
      const expected = Math.max(
        floor,
        SPAWN_STARTUP_HEADROOM_S + Math.ceil(bytes / SPAWN_MATERIALIZE_BYTES_PER_S),
      );
      expect(spawnVisibilityTimeoutS(bytes)).toBe(expected);
    }
  });

  test('never returns BELOW the flat value it replaces — a small template still fails fast', () => {
    const floor = policyFor('sandbox.create').visibilityTimeoutS;
    for (const bytes of [1, 1024, 1024 * 1024, 100 * 1024 * 1024]) {
      expect(spawnVisibilityTimeoutS(bytes)!).toBeGreaterThanOrEqual(floor);
    }
    expect(spawnVisibilityTimeoutS(1)).toBe(floor);
  });

  test('it really reads the size — two templates differing only in bytes differ', () => {
    expect(spawnVisibilityTimeoutS(80 * GIB)).toBeGreaterThan(spawnVisibilityTimeoutS(20 * GIB)!);
  });

  test('monotonic in size: a bigger template never gets a shorter deadline', () => {
    let prev = 0;
    for (let gib = 1; gib <= 100; gib++) {
      const v = spawnVisibilityTimeoutS(gib * GIB)!;
      expect(v).toBeGreaterThanOrEqual(prev);
      prev = v;
    }
  });

  test('a template with no CAS size gets undefined, NOT a fabricated deadline', () => {
    // Legacy host-pinned templates have always run on the table value. Minting a
    // multi-hour deadline for a template whose size we do not know would strand
    // a genuinely dead agent's sandbox in 'provisioning' on a guess.
    for (const v of [null, undefined, 0, -1, NaN, Infinity]) {
      expect(spawnVisibilityTimeoutS(v as number)).toBeUndefined();
    }
  });
});

describe('both spawn ops are sized identically', () => {
  // The defect was asymmetry between two arms of one enqueue, so this is the
  // property that matters: nothing in the policy layer may distinguish them.
  test('create and restore_clone start from the same flat value', () => {
    expect(policyFor('sandbox.restore_clone').visibilityTimeoutS)
      .toBe(policyFor('sandbox.create').visibilityTimeoutS);
  });

  test('and neither is given a size-derived deadline the other is denied', () => {
    // One function, no op parameter — asymmetry is unrepresentable.
    expect(spawnVisibilityTimeoutS.length).toBe(1);
  });
});

describe('the call site wires it to BOTH arms', () => {
  const src = strippedSrc(SANDBOXES_TS);

  test('sandboxes.ts uses the shared helper rather than an inline formula', () => {
    expect(src).toContain('spawnVisibilityTimeoutS(');
    // The inline 5 MiB/s literal is what drifted out of sync with the restore
    // arm for four days. It must not come back at this call site.
    expect(src).not.toContain('5 * 1024 * 1024');
  });

  test('the visibility timeout is NOT gated on useRestore', () => {
    // THE REGRESSION GUARD. `if (!useRestore && tpl.manifestS3Key …)` is the
    // exact line that produced 31 consecutive failures.
    //
    // It is asserted STRUCTURALLY, and the first draft of this guard is why.
    // That draft sliced from `createVisTimeoutS` to the next `;` and asserted no
    // `useRestore` — and it PASSED against the pre-fix source, because
    // `let createVisTimeoutS: number | undefined;` ends at a `;` of its own and
    // the `if (!useRestore …)` block that actually did the gating sat after it.
    // A guard that reads the declaration instead of the assignment fences
    // nothing. So: require the single-expression `const` form, which makes
    // "computed for one arm only" unrepresentable rather than merely absent —
    // a const cannot be assigned inside a later `if`.
    expect(src).toMatch(/const\s+createVisTimeoutS\s*=/);
    expect(src).not.toMatch(/let\s+createVisTimeoutS/);

    // …and with the const form the statement IS the whole computation, so
    // scoping to its `;` now genuinely covers every branch of it. The enqueue
    // below legitimately branches on useRestore to pick the op, which is why
    // this is scoped rather than a whole-file search.
    const from = src.search(/const\s+createVisTimeoutS\s*=/);
    const assign = src.slice(from, src.indexOf(';', from));
    expect(assign).not.toContain('useRestore');
  });

  test('the computed timeout is still actually passed to enqueueHostCommand', () => {
    // A deadline that is computed and dropped is the same outage with better
    // comments.
    expect(src).toContain('visibilityTimeoutS: createVisTimeoutS');
  });

  test('both ops are still enqueued from this one site', () => {
    expect(src).toContain("useRestore ? 'sandbox.restore_clone' : 'sandbox.create'");
  });
});
