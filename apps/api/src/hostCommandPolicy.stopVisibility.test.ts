// The stop deadline must outlive the host's own prefault budget AND the staging
// clone the stop now takes.
//
// THE BUG THIS FENCES: stopping a sandbox that was resumed from a stop-snap makes
// the host-agent wait for cloud-hypervisor's UFFD background prefault to confirm
// before it writes a memory snapshot (snapshotting mid-prefault yields an image
// that restores a braindead guest). That wait is sized by guest RAM —
// prefaultWaitBudget() in hosts/host-agent/cmd/host-agent/pause.go: 45 s + 30 s/GiB,
// capped at 900 s, with an unknown size getting the cap.
//
// The control plane's reconciler (reconciler.ts §3.1) declares any in_progress
// command past visibility_timeout_s a host-agent crash. With sandbox.stop pinned at
// a flat 120 s, every stop whose prefault wait ran longer got that verdict while the
// host was working correctly.
//
// WHAT THAT VERDICT COSTS — stated exactly, because an earlier version of this file
// asserted a 24 h hard delete in the failure message of its central sizing test and
// the repo refutes it three lines from where the claim was made. The command row
// goes terminal, so the host's real completion lands on a finished row and is
// dropped as a duplicate (api/hosts.ts, origCmd.finishedAt); the sandbox row is left
// in 'stopping'; the stuck-transition sweep truth-sources it by ping and converges it
// to 'stopped' (reconciler.ts:3105), or — if the CP cannot reach the guest at all —
// waits out the ≥3 min cmd_settled fence and enqueues a SECOND sandbox.stop. It is
// NOT reaped to failed-start: reconciler.ts:3049 restricts that reap to
// starting/resuming, in those words, "a failed STOP can leave the guest alive". A
// source guard below holds that restriction in place, because it is the load-bearing
// half of this correction.
//
// SECOND THING INSIDE THE SAME WINDOW (added with the stop-snap staging clone).
// pauseAndSave now reflink-clones the rootfs + stop-snap SYNCHRONOUSLY, before the
// stop returns, so the uploader reads an immutable tree instead of the live jaildir
// a concurrent /start can rewrite. That clone is `cp --reflink=always` on the same
// data root as sandbox.backup's, and 30-70 s of the old 120 s slack was already
// committed to the memory snapshot. The clone budget is therefore per-row on
// sandboxes.disk_gb, for the same reason the prefault budget is per-row on ram_mb:
// a blanket constant would buy the 100 GiB box its headroom by taking a 512 MiB
// box's fail-loud-in-3-minutes away.
//
// So the property under test is a strict inequality, checked against an INDEPENDENT
// transcription of the host's formula (not by calling the CP's own helper twice):
//
//     cpVisibilityTimeout(ramMb, diskGb)  >  hostPrefaultBudget(ramMb)
//
// plus a drift guard that reads pause.go and fails if the constants this test
// mirrors have moved — the forcing function that makes a change to one end notice
// the other.
//
// Run: cd apps/api && bun test src/hostCommandPolicy.stopVisibility.test.ts
import { test, expect, describe, mock, beforeEach } from 'bun:test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

// ── stub DB ─────────────────────────────────────────────────────────────────
// `execute` answers the ram_mb + disk_gb lookup; `insert().values()` captures the
// row that would have gone into host_commands. `select` exists only because the
// egress replay reaches for it on fresh-TAP ops, which this file does not exercise.
let sbxRow: { ramMb: unknown; diskGb?: unknown } | null = null;
let executes = 0;
let executeThrows = false;
let enqueued: any = null;
let lastQuery = '';

const stubDb = {
  execute: async (q: unknown) => {
    executes++;
    // Kept so a test can assert on the SQL itself. A stub that answers whatever it
    // is asked cannot tell "reads disk_gb" from "reads ram_mb and makes the rest
    // up" — the mutation of dropping the column from the SELECT passed every other
    // assertion in this file.
    lastQuery = JSON.stringify(q);
    if (executeThrows) throw new Error('connection reset');
    return sbxRow ? [sbxRow] : [];
  },
  select: () => { throw new Error('stopVisibility stub: no select expected'); },
  insert: (_t: unknown) => ({ values: async (v: any) => { enqueued = v; } }),
};
mock.module('./db/client', () => ({ db: stubDb }));

const {
  enqueueHostCommand,
  stopVisibilityTimeoutS,
  hostPrefaultBudgetS,
  stopStageCloneBudgetS,
  policyFor,
  PREFAULT_GATED_OPS,
  PREFAULT_HOST_CEILING_S,
  STOP_WORK_SLACK_S,
  STOP_STAGE_S_PER_GIB,
  STOP_STAGE_CEILING_S,
  SANDBOX_MAX_DISK_GB,
} = await import('./hostCommandPolicy');

beforeEach(() => {
  sbxRow = { ramMb: 8192, diskGb: 10 };
  executes = 0; executeThrows = false; enqueued = null; lastQuery = '';
});

const HOST_AGENT_DIR = join(import.meta.dir, '../../../hosts/host-agent/cmd/host-agent');
const PAUSE_GO = join(HOST_AGENT_DIR, 'pause.go');
const MAIN_GO = join(HOST_AGENT_DIR, 'main.go');

/** Strip `//` comment lines before matching. A fix's own comment names the thing it
 *  replaced, so an un-stripped source guard passes on the explanation instead of on
 *  the code — this repo has been burned by exactly that. */
function strippedSrc(path: string): string {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(l => !l.trimStart().startsWith('//'))
    .join('\n');
}

// ── the reference: hosts/host-agent/cmd/host-agent/pause.go ─────────────────
//
// Transcribed from prefaultWaitBudget(), Go semantics included. Go computes in
// integer nanoseconds — `45*time.Second + time.Duration(ramMb)*30*time.Second/1024`
// — so the per-GiB term truncates DOWN, and the cap is applied to the total. This
// is deliberately NOT hostPrefaultBudgetS(): a test that called the CP's own mirror
// would pass even if both ends drifted together in the wrong direction.
const HOST_CEILING_S = 900;
function hostBudgetS(ramMb: number): number {
  if (ramMb <= 0) return HOST_CEILING_S;                 // unknown size → the cap
  const ns = 45e9 + Math.trunc((ramMb * 30e9) / 1024);
  return Math.min(ns / 1e9, HOST_CEILING_S);
}

// ── 1. THE INVARIANT ────────────────────────────────────────────────────────

describe('CP stop deadline is strictly later than the host prefault budget', () => {
  // The sizes named in the task plus the boundaries that the two formulas round
  // in opposite directions at: sub-GiB, either side of a GiB, and either side of
  // the 29184 MiB point where the host's budget saturates its cap.
  const SIZES = [0, 512, 8192, 16384, 32768, 1, 1023, 1024, 1025, 29183, 29184, 29185];

  for (const ramMb of SIZES) {
    test(`ramMb=${ramMb}`, () => {
      const host = hostBudgetS(ramMb);
      const cp = stopVisibilityTimeoutS(ramMb, 2);
      expect(cp, `CP deadline ${cp}s must exceed host budget ${host}s at ramMb=${ramMb}`)
        .toBeGreaterThan(host);
      // Not merely greater — greater by the slack that has to cover the snapshot
      // write happening AFTER the wait, poll-to-execute lag, and clock skew, PLUS
      // the staging clone that now runs after both of those.
      expect(cp - host).toBeGreaterThanOrEqual(STOP_WORK_SLACK_S + stopStageCloneBudgetS(2));
    });
  }

  test('the whole accepted range holds, not just the sampled sizes', () => {
    // ramMb is validated to <= 32768 in POST /v1/sandboxes; sweep past it anyway,
    // since raising that ceiling must not silently reopen this bug.
    for (let ramMb = 0; ramMb <= 40960; ramMb += 7) {
      expect(stopVisibilityTimeoutS(ramMb, 2)).toBeGreaterThan(hostBudgetS(ramMb));
    }
  });

  test('an unknown size gets the MOST generous deadline, never the floor', () => {
    // Guessing small is the guess that reaps a live host. null/undefined/NaN/0 and
    // a negative all mean "we do not know", and all resolve to the cap-based value —
    // for the disk half as well as the RAM half.
    const unknown = PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S + STOP_STAGE_CEILING_S;
    for (const v of [null, undefined, NaN, 0, -1, 'nonsense' as any]) {
      expect(stopVisibilityTimeoutS(v, v)).toBe(unknown);
      expect(hostPrefaultBudgetS(v)).toBe(PREFAULT_HOST_CEILING_S);
      expect(stopStageCloneBudgetS(v)).toBe(STOP_STAGE_CEILING_S);
    }
    expect(unknown).toBe(1420);
  });

  test('a small guest still fails loud fast — the point of a short timeout', () => {
    // The property the flat 120 s existed to provide must survive, and so must the
    // reason the clone budget is per-row: a pt-base-class box (512 MiB RAM, the
    // 2 GiB template default disk) still fails loud in ~3 minutes.
    expect(stopVisibilityTimeoutS(512, 2)).toBe(188);
    expect(stopVisibilityTimeoutS(768, 2)).toBeLessThan(300);
    // …while the guests that can justify it get the long ones.
    expect(stopVisibilityTimeoutS(4096, 20)).toBe(365);     // the modal prod box
    expect(stopVisibilityTimeoutS(8192, 10)).toBe(445);
    expect(stopVisibilityTimeoutS(16384, 50)).toBe(845);
    expect(stopVisibilityTimeoutS(32768, 100)).toBe(1420);
  });

  test('the deadline never DROPS below the old flat value', () => {
    // A regression that made some size shorter than 120 s would be a new bug wearing
    // the fix's clothes.
    const flat = policyFor('sandbox.stop').visibilityTimeoutS;
    expect(flat).toBe(120);
    for (let ramMb = 0; ramMb <= 32768; ramMb += 13) {
      expect(stopVisibilityTimeoutS(ramMb, 1)).toBeGreaterThanOrEqual(flat);
    }
  });
});

// ── 1b. THE STAGING CLONE FITS INSIDE THE SAME DEADLINE ─────────────────────
//
// Sized from PAIRED data, not from a quoted outlier. main.go:2684 logs
// `backup uploaded (clone=%dms …)` for EVERY successful backup — the same
// `cp --reflink=always` of a sandbox rootfs on the same data root that pauseAndSave
// now runs — and sandboxes.disk_gb says how big each one was. 533 such clones from
// node-1's journal over the 7 days to 2026-08-12, joined on sandbox id, give a worst
// case per size. Those are the numbers below.
//
// The `slow backup reflink` line (main.go, `if cloneMs > 60000`) is NOT the source,
// and must not become it: at 60,000 ms it is exactly 3 s/GiB for a 20 GiB box, so
// every sample it shows is a violation of a 3 s/GiB budget by construction. Sizing a
// rate off a sample censored at that rate is how the previous draft got 3.

/** Worst measured clone per disk size, milliseconds. Excludes ONE sample — the
 *  460,796 ms clone of a 20 GiB box at 2026-08-12 00:23:44, which overlapped a
 *  restoreClone reporting TOTAL=471,004 ms on the same host. That is a host-wide
 *  I/O stall with louder symptoms of its own, and no per-row rate can price it. */
const WORST_CLONE_MS_BY_DISK_GB: Record<number, number> = {
  4: 3_988,
  20: 75_831,
  40: 110_623,
  60: 30_930,
};
/** "30-70 s on prod NVMe for an 8 GiB guest" — hostCommandPolicy.ts's own account
 *  of what the 120 s slack was already spent on before any clone existed. */
const MEM_SNAPSHOT_WORST_S = 70;

describe('the deadline covers the staging clone the stop now takes', () => {
  test('the per-GiB budget is a CEILING over every measured clone, at every size', () => {
    // This is the whole of the re-derivation in one assertion. At 3 s/GiB the 20 GiB
    // row fails — 60 s of budget against a 75.8 s observation — and 20 GiB is 223 of
    // the fleet's 335 live boxes, so that is not a corner.
    for (const [gb, ms] of Object.entries(WORST_CLONE_MS_BY_DISK_GB)) {
      const disk = Number(gb);
      expect(stopStageCloneBudgetS(disk),
        `${disk} GiB is budgeted ${stopStageCloneBudgetS(disk)}s against a measured ${ms / 1000}s clone — `
        + 'the budget is a coin-flip rather than a ceiling at this size')
        .toBeGreaterThanOrEqual(ms / 1000);
    }
    // …and the rate itself covers the worst per-GiB rate in the sample, so a size
    // nobody has measured yet is covered too.
    const worstRate = Math.max(...Object.entries(WORST_CLONE_MS_BY_DISK_GB)
      .map(([gb, ms]) => ms / 1000 / Number(gb)));
    expect(worstRate).toBeCloseTo(3.79, 2);              // the 20 GiB box, 75,831 ms
    expect(STOP_STAGE_S_PER_GIB).toBeGreaterThanOrEqual(worstRate);
  });

  test('the TOTAL deadline still absorbs it once the memory snapshot is paid for', () => {
    // What is left for the clone AFTER the host's prefault wait and the memory
    // snapshot both spend their share. The prefault term drops out — it is the same
    // on both sides — so this is a property of the slack plus the clone budget.
    for (const ramMb of [512, 4096, 8192, 16384, 32768]) {
      for (const [gb, ms] of Object.entries(WORST_CLONE_MS_BY_DISK_GB)) {
        const disk = Number(gb);
        const spare = stopVisibilityTimeoutS(ramMb, disk) - hostPrefaultBudgetS(ramMb) - MEM_SNAPSHOT_WORST_S;
        expect(spare, `only ${spare}s left for a clone prod has measured at ${ms / 1000}s `
          + `(ramMb=${ramMb} diskGb=${disk}) — past the deadline the command is marked failed, `
          + "the host's real completion is dropped by the origCmd.finishedAt guard, and the row "
          + "sits in 'stopping' until a reaper converges it").toBeGreaterThanOrEqual(ms / 1000);
      }
    }
  });

  test('it is a per-ROW budget, not a blanket bump of the slack constant', () => {
    // The thing a raised STOP_WORK_SLACK_S would destroy. Raising the constant to
    // cover a 100 GiB clone hands the same 400 s to a 2 GiB box, whose whole stop
    // used to be judged in 3 minutes.
    expect(STOP_WORK_SLACK_S).toBe(120);
    const small = stopVisibilityTimeoutS(512, 2);
    const large = stopVisibilityTimeoutS(512, 100);
    expect(large - small).toBe(stopStageCloneBudgetS(100) - stopStageCloneBudgetS(2));
    expect(small, 'a 512 MiB / 2 GiB box no longer fails loud in ~3 minutes').toBeLessThan(200);
    expect(large).toBeGreaterThan(small + 250);
  });

  test('the clone budget is bounded by the largest disk the API will accept', () => {
    // Same shape as hostPrefaultBudgetS's cap: linear, then flat. Without a cap a
    // corrupt disk_gb would mint a deadline no reconciler would ever reap, leaving
    // the sandbox stuck in 'stopping' instead of failing loud.
    expect(stopStageCloneBudgetS(SANDBOX_MAX_DISK_GB)).toBe(STOP_STAGE_CEILING_S);
    expect(stopStageCloneBudgetS(SANDBOX_MAX_DISK_GB * 100)).toBe(STOP_STAGE_CEILING_S);
    // …and it rounds UP, never down: a fractional GiB must not be budgeted at zero.
    expect(stopStageCloneBudgetS(0.5)).toBe(STOP_STAGE_S_PER_GIB * 1);
  });
});

// ── 2. the enqueue path actually writes it ──────────────────────────────────

describe('enqueueHostCommand applies the per-row deadline', () => {
  test('sandbox.stop looks the guest up and queues the RAM+DISK-derived deadline', async () => {
    sbxRow = { ramMb: 16384, diskGb: 50 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    // ONE query for both columns — this runs on every stop, from ~10 call sites.
    expect(executes).toBe(1);
    expect(enqueued.visibilityTimeoutS).toBe(845);
    expect(enqueued.visibilityTimeoutS).toBeGreaterThan(hostBudgetS(16384));
  });

  test('the disk column is really read — two rows differing only in disk_gb differ', async () => {
    // Guards the half of the lookup that is easiest to drop: selecting ram_mb and
    // then computing the clone budget from a constant would pass every test above.
    sbxRow = { ramMb: 8192, diskGb: 2 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(lastQuery, 'the lookup does not SELECT disk_gb — the clone budget would be computed from '
      + 'a column nobody read, which no arithmetic assertion in this file can detect').toContain('disk_gb');
    const small = enqueued.visibilityTimeoutS;
    sbxRow = { ramMb: 8192, diskGb: 100 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS - small).toBe(stopStageCloneBudgetS(100) - stopStageCloneBudgetS(2));
  });

  test('sandbox.pause too — it has no host handler yet, and must be sized when it grows one', async () => {
    sbxRow = { ramMb: 32768, diskGb: 100 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.pause', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1420);
  });

  test('a sandbox row that has vanished mid-flight gets the unknown-size deadline', async () => {
    sbxRow = null;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1420);
  });

  test('a row with ram_mb but a NULL disk_gb still gets the generous clone budget', async () => {
    // disk_gb is NOT NULL today, but a partial read (a projection that drops it, a
    // legacy row) must degrade the same way an unreadable row does — generously.
    sbxRow = { ramMb: 8192 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(405 + STOP_STAGE_CEILING_S);
  });

  test('a DB failure DEGRADES to the generous deadline — it does not fail the stop', async () => {
    // Opposite of the egress replay's fail-closed rule, on purpose: not knowing the
    // size costs crash-detection latency, whereas refusing to enqueue would fail a
    // user's stop (or strand a reaper's) on a transient blip.
    executeThrows = true;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued).not.toBeNull();
    expect(enqueued.visibilityTimeoutS).toBe(1420);
  });

  test('an explicit caller override still wins, and skips the lookup', async () => {
    await enqueueHostCommand({
      hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop',
      payload: { sandboxId: 'sbx_1' }, visibilityTimeoutS: 42,
    });
    expect(enqueued.visibilityTimeoutS).toBe(42);
    expect(executes).toBe(0);
  });

  test('non-gated ops keep the table value and grow NO query', async () => {
    // sandbox.exec is a hot path; a per-call sandbox lookup would be a real cost.
    for (const op of ['sandbox.exec', 'sandbox.delete', 'sandbox.snapshot', 'sandbox.archive']) {
      executes = 0; enqueued = null;
      await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op, payload: { sandboxId: 'sbx_1' } });
      expect(executes, `${op} must not query the sandbox row`).toBe(0);
      expect(enqueued.visibilityTimeoutS, op).toBe(policyFor(op).visibilityTimeoutS);
    }
  });

  test('a host-scoped stop (no sandboxId) falls back to the table value', async () => {
    await enqueueHostCommand({ hostId: 'h1', sandboxId: null, op: 'sandbox.stop', payload: {} });
    expect(executes).toBe(0);
    expect(enqueued.visibilityTimeoutS).toBe(120);
  });
});

// ── 3. drift guard: the two ends must move together ─────────────────────────

describe('the host formula this test mirrors has not moved', () => {
  test('pause.go is where we think it is', () => {
    expect(existsSync(PAUSE_GO), `expected the host prefault budget at ${PAUSE_GO}`).toBe(true);
  });

  test('prefaultWaitBudget still uses 45 s + 30 s/GiB capped at 900 s', () => {
    // If this fails, the host changed its budget and the CP's mirror
    // (PREFAULT_HOST_* in hostCommandPolicy.ts) plus hostBudgetS() above must be
    // updated in the same change. That is the whole point of the guard: neither end
    // of this invariant may move alone.
    const src = readFileSync(PAUSE_GO, 'utf8');
    const fn = src.slice(src.indexOf('func prefaultWaitBudget('));
    expect(fn.length, 'prefaultWaitBudget not found in pause.go').toBeGreaterThan(100);
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('45*time.Second');
    expect(body).toContain('30*time.Second/1024');
    // The ceiling lives in a named constant now, so assert on that declaration
    // rather than on a literal inside the function.
    expect(src).toContain(`const prefaultCeilingMax = ${PREFAULT_HOST_CEILING_S} * time.Second`);
    expect(body).toContain('ceiling := prefaultCeilingMax');
    // Unknown size returns the ceiling, not the floor — the CP mirrors this.
    expect(body).toContain('if ramMb <= 0 {');
    expect(body).toContain('return ceiling');
  });

  test('the operator knob CANNOT raise the host above the CP ceiling', () => {
    // The invariant used to rest on a comment telling operators not to raise
    // PT_PREFAULT_WAIT_MAX_S past the ceiling. A knob that can reintroduce a
    // data-loss bug when turned the wrong way is not a knob, so the host clamps
    // it. Lowering must still work — that direction is always safe, since the
    // host then gives up before the CP would ever reap it.
    const src = readFileSync(PAUSE_GO, 'utf8');
    const fn = src.slice(src.indexOf('func prefaultWaitBudget('));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toContain('PT_PREFAULT_WAIT_MAX_S');
    expect(body, 'the override must be clamped to the compiled-in ceiling, not merely documented')
      .toContain('if ceiling > prefaultCeilingMax {');
    expect(body).toContain('ceiling = prefaultCeilingMax');
    // Each end names the other file, so a reader of either finds the pair.
    const cp = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
    expect(cp).toContain('PT_PREFAULT_WAIT_MAX_S');
    expect(cp).toContain('hosts/host-agent/cmd/host-agent/pause.go');
    expect(src).toContain('apps/api/src/hostCommandPolicy.ts');
  });

  test('pauseAndSave still takes the staging clone INSIDE the stop', () => {
    // The clone budget's entire premise. If the staging ever moves off the stop
    // path (into the upload goroutine, or a separate command), this budget is
    // paying for something that no longer happens there — and if it moves the other
    // way, onto a path with no budget, the reap-as-crash bug reopens on that path.
    const src = strippedSrc(PAUSE_GO);
    const stage = src.indexOf('stageSnapForUpload(sandboxID, jailDirSnap)');
    const spawn = src.indexOf('go func() {\n\t\t\tdefer mu.Unlock()');
    expect(stage, 'pauseAndSave no longer stages the upload clone').toBeGreaterThan(-1);
    expect(spawn).toBeGreaterThan(-1);
    expect(stage, 'the clone moved into the async upload goroutine — this deadline now over-budgets '
      + 'the stop, and the clone no longer pairs the disk image with the memory image').toBeLessThan(spawn);
  });

  test('the UNCENSORED clone measurement this budget is derived from still exists', () => {
    // main.go:2684 logs clone= on every successful backup. That line IS the data
    // source: it is what let the rate be re-derived from (disk_gb, clone ms) pairs
    // instead of from the >60,000 ms line, which shows only the samples that already
    // exceed a 3 s/GiB budget for the fleet's modal 20 GiB box.
    const src = strippedSrc(MAIN_GO);
    expect(src, 'the per-backup clone timing is gone from main.go — the only paired '
      + '(size, duration) sample this rate can be re-derived from goes with it')
      .toContain('backup uploaded (clone=%dms');
    // The censored line, kept named so nobody sizes a rate off it again.
    expect(src, 'the 60,000 ms slow-clone threshold moved; if it is now the only clone '
      + 'log left, re-read the note above STOP_STAGE_S_PER_GIB before trusting it')
      .toContain('if cloneMs > 60000 {');
  });

  test('the largest disk the API accepts is still what the ceiling assumes', () => {
    // The unknown-size answer and the clamp are both SANDBOX_MAX_DISK_GB. Raising
    // the API cap without raising this hands a 200 GiB box a 100 GiB budget.
    const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
    expect(src).toMatch(new RegExp(`diskGb:\\s*z\\.number\\(\\)\\.int\\(\\)\\.min\\(1\\)\\.max\\(${SANDBOX_MAX_DISK_GB}\\)`));
  });

  test('every gated op is one the host can actually block in', () => {
    // pauseAndSave holds the prefault gate, and main.go reaches it from exactly one
    // op today. A new gated op added here without a host handler is harmless; a host
    // handler that starts blocking WITHOUT being listed here is the regression.
    expect([...PREFAULT_GATED_OPS].sort()).toEqual(['sandbox.pause', 'sandbox.stop']);
    for (const op of PREFAULT_GATED_OPS) {
      expect(policyFor(op).visibilityTimeoutS, `${op} must still have a table fallback`).toBe(120);
    }
  });
});

// ── 4. the consequence this file states must stay TRUE ──────────────────────
//
// A comment that overstates a consequence is worse than no comment: it is the
// defect that sank the previous attempt at this change, and no arithmetic test can
// catch it. These guards pin the two claims that carry weight — that a reaped stop
// does NOT become a failed-start, and that we say why the 345,753 ms figure is not
// in the sample.

describe('the consequence chain this deadline is argued from', () => {
  const RECONCILER = join(import.meta.dir, 'reconciler.ts');

  test("no failed-start WRITER can take a 'stopping' row", () => {
    // reconciler.ts:3049 states the rule in words — "Restricted to starting/resuming
    // — a failed STOP can leave the guest alive, so stopping still truth-sources via
    // ping" — and every failed-start writer honours it. Widening any of them to admit
    // 'stopping' would make the comment above stopVisibilityTimeoutS false AND put a
    // customer's stopped sandbox on the 24 h purge, which is exactly the consequence
    // that was asserted here before anyone checked it.
    //
    // Scoped to the WRITE's own statement (up to the next ` or ;), not to a fixed
    // character window: a wide window trips over the unrelated stuck-stopping
    // convergence that lives twenty lines below the reap.
    for (const file of [RECONCILER, join(import.meta.dir, 'api/hosts.ts')]) {
      const src = strippedSrc(file);
      let checked = 0;
      for (const m of src.matchAll(/state\s*[=:]\s*'failed-start'/g)) {
        const from = m.index!;
        const ends = ['`', ';'].map(c => src.indexOf(c, from)).filter(n => n >= 0);
        const stmt = src.slice(from, ends.length ? Math.min(...ends) : from + 400);
        expect(stmt.includes("'stopping'"),
          `a failed-start write in ${file} is gated on a set that includes 'stopping'. The stop `
          + `deadline's stated consequence (a spurious failed command, the host's completion `
          + `dropped, then convergence to 'stopped') is then wrong, and the real one IS a 24 h `
          + `hard delete:\n${stmt}`).toBe(false);
        checked++;
      }
      expect(checked, `no failed-start writes found in ${file} — this guard asserts nothing`)
        .toBeGreaterThan(0);
    }
    const rec = strippedSrc(RECONCILER);
    // The reap's own branch condition, so adding `|| row.state === 'stopping'` fails here.
    expect(rec, 'the failed-start reap is no longer restricted to starting/resuming')
      .toContain("if ((row.state === 'starting' || row.state === 'resuming') && row.cmd_status !== 'done') {");
    // …and the convergence a stopping row takes instead must still be there.
    expect(rec, "the stuck-stopping path no longer converges the row to 'stopped'")
      .toContain("SET state='stopped', stopped_at=NOW() WHERE id=${id} AND state='stopping'");
  });

  test('hostCommandPolicy.ts says why the 345,753 ms clone is excluded', () => {
    // Without this, the next person to re-derive the rate reads main.go's
    // "Kortix 2026-08-10: 345,753ms on one sandbox" against a 60 GiB rootfs, gets
    // 5.76 s/GiB, and concludes this budget is half what it should be. It was a
    // backup PAUSE under a reflink FALLBACK, and #593 removed the fallback.
    const cp = readFileSync(join(import.meta.dir, 'hostCommandPolicy.ts'), 'utf8');
    expect(cp).toContain('345,753');
    expect(cp, 'name the commit — the reason lives in its message, not in any file here')
      .toContain('cb993764');
    // The claim only holds while the staging clone refuses a byte copy.
    expect(strippedSrc(join(HOST_AGENT_DIR, 'snapupload_stage.go'))).toContain('"--reflink=always"');
  });

  test('the staging clone yields the last slot to a spawn', () => {
    // The CP half of a host-side trade, recorded here because this file is what
    // budgets the stop and the queueing this admits is spent inside that budget.
    // cloneGate is cap 4 / bgCap 3 and the staging clone takes it as background, so
    // a burst of stops can never hold every slot from a user's create. If that ever
    // flips to foreground, the deadline below is no longer the thing under pressure
    // — sandbox.create's flat 180 s is.
    const gate = strippedSrc(join(HOST_AGENT_DIR, 'buildio.go'));
    expect(gate, 'cloneGate is no longer a prioritised gate — background stop clones can hold '
      + 'every slot, which is the create-starvation regression heavyOpsGate was reshaped for')
      .toContain('var cloneGate = newHeavyGate(4, 3)');
    expect(strippedSrc(join(HOST_AGENT_DIR, 'snapupload_stage.go')),
      'the staging clone no longer acquires cloneGate as background')
      .toContain('cloneGate.acquire(true)');
  });
});
