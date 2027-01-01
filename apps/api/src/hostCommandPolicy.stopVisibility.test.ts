// The stop deadline must outlive the host's own prefault budget, and the START
// deadline must outlive the staging clone a start can be made to wait for.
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
// So the property under test is a strict inequality, checked against an INDEPENDENT
// transcription of the host's formula (not by calling the CP's own helper twice):
//
//     cpVisibilityTimeout(ramMb)  >  hostPrefaultBudget(ramMb)
//
// plus a drift guard that reads pause.go and fails if the constants this test
// mirrors have moved — the forcing function that makes a change to one end notice
// the other.
//
// THE CLONE BUDGET MOVED TO sandbox.start, AND THE ASSERTIONS THAT SAID OTHERWISE
// ARE GONE ON PURPOSE. This file used to assert that pauseAndSave takes the staging
// reflink INSIDE the stop, because it did, and the stop's deadline was sized for it.
// Taking it there cost every stop the whole clone — prod p50 1,514 ms → 28,959 ms,
// max 66,122 ms, reproduced on all three hosts at the roll that shipped it — for a
// guarantee that never needed it: the clone must precede the GUEST RUNNING AGAIN,
// not the stop returning, and the /start fence (awaitSnapStaging) is that guarantee.
// The host now acquires the fence inside the stop and clones behind it. So:
//
//   - sandbox.stop's deadline goes back to prefault + slack, which is what its work
//     is again. Nothing disk-sized happens inside that command any more.
//   - sandbox.start's deadline grows the disk term, because a start racing its own
//     stop's clone is what waits now — and under-budgeting THAT side is far worse
//     than under-budgeting the stop: reconciler.ts:3064 turns a reaped 'starting'
//     row into failed-start + releaseCapacity + sandbox.delete, which destroys the
//     disk of a sandbox whose host was healthy all along.
//
// The guards below therefore pin the NEW pairing (fence taken before the stop
// returns, clone taken behind it) with the same source-reading discipline.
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
  startVisibilityTimeoutS,
  hostPrefaultBudgetS,
  stageCloneBudgetS,
  policyFor,
  PREFAULT_GATED_OPS,
  STAGE_FENCED_OPS,
  PREFAULT_HOST_CEILING_S,
  STOP_WORK_SLACK_S,
  STAGE_CLONE_S_PER_GIB,
  STAGE_CLONE_CEILING_S,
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
      const cp = stopVisibilityTimeoutS(ramMb);
      expect(cp, `CP deadline ${cp}s must exceed host budget ${host}s at ramMb=${ramMb}`)
        .toBeGreaterThan(host);
      // Not merely greater — greater by the slack that has to cover the snapshot
      // write happening AFTER the wait, poll-to-execute lag, and clock skew.
      expect(cp - host).toBeGreaterThanOrEqual(STOP_WORK_SLACK_S);
    });
  }

  test('the whole accepted range holds, not just the sampled sizes', () => {
    // ramMb is validated to <= 32768 in POST /v1/sandboxes; sweep past it anyway,
    // since raising that ceiling must not silently reopen this bug.
    for (let ramMb = 0; ramMb <= 40960; ramMb += 7) {
      expect(stopVisibilityTimeoutS(ramMb)).toBeGreaterThan(hostBudgetS(ramMb));
    }
  });

  test('the stop deadline is a function of RAM ALONE', () => {
    // The disk term moved to sandbox.start with the clone that justified it. A
    // deadline that still varies with the rootfs means the host put the clone back
    // inside the stop — which is the 19x stop-latency regression, not a rounding
    // detail — or that this side kept paying for work it no longer does.
    for (const ramMb of [512, 4096, 8192, 32768]) {
      const base = stopVisibilityTimeoutS(ramMb);
      for (const diskGb of [1, 20, 100, 100_000]) {
        expect((stopVisibilityTimeoutS as any)(ramMb, diskGb),
          `the stop deadline changed with disk_gb=${diskGb} at ramMb=${ramMb}`).toBe(base);
      }
      expect(base).toBe(hostPrefaultBudgetS(ramMb) + STOP_WORK_SLACK_S);
    }
  });

  test('an unknown size gets the MOST generous deadline, never the floor', () => {
    // Guessing small is the guess that reaps a live host. null/undefined/NaN/0 and
    // a negative all mean "we do not know", and all resolve to the cap-based value —
    // on the start side as well as the stop side.
    const unknownStop = PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S;
    const unknownStart = policyFor('sandbox.start').visibilityTimeoutS + STAGE_CLONE_CEILING_S;
    for (const v of [null, undefined, NaN, 0, -1, 'nonsense' as any]) {
      expect(stopVisibilityTimeoutS(v)).toBe(unknownStop);
      expect(startVisibilityTimeoutS(v)).toBe(unknownStart);
      expect(hostPrefaultBudgetS(v)).toBe(PREFAULT_HOST_CEILING_S);
      expect(stageCloneBudgetS(v)).toBe(STAGE_CLONE_CEILING_S);
    }
    expect(unknownStop).toBe(1020);
    expect(unknownStart).toBe(580);
  });

  test('a small guest still fails loud fast — the point of a short timeout', () => {
    // The property the flat 120 s existed to provide must survive: a pt-base-class
    // box (512 MiB RAM) still fails loud in ~3 minutes.
    expect(stopVisibilityTimeoutS(512)).toBe(180);
    expect(stopVisibilityTimeoutS(768)).toBeLessThan(300);
    // …while the guests that can justify it get the long ones.
    expect(stopVisibilityTimeoutS(4096)).toBe(285);     // the modal prod box
    expect(stopVisibilityTimeoutS(8192)).toBe(405);
    expect(stopVisibilityTimeoutS(16384)).toBe(645);
    expect(stopVisibilityTimeoutS(32768)).toBe(1020);
    // Same shape on the start side, keyed to disk instead of RAM.
    expect(startVisibilityTimeoutS(2)).toBe(188);
    expect(startVisibilityTimeoutS(20)).toBe(260);      // the modal prod box
    expect(startVisibilityTimeoutS(50)).toBe(380);
    expect(startVisibilityTimeoutS(100)).toBe(580);
  });

  test('neither deadline DROPS below the flat table value it replaces', () => {
    // A regression that made some size shorter would be a new bug wearing the fix's
    // clothes — and on the start side a short deadline is the one that deletes a
    // customer's disk.
    const flatStop = policyFor('sandbox.stop').visibilityTimeoutS;
    const flatStart = policyFor('sandbox.start').visibilityTimeoutS;
    expect(flatStop).toBe(120);
    expect(flatStart).toBe(180);
    for (let ramMb = 0; ramMb <= 32768; ramMb += 13) {
      expect(stopVisibilityTimeoutS(ramMb)).toBeGreaterThanOrEqual(flatStop);
    }
    for (let diskGb = 0; diskGb <= SANDBOX_MAX_DISK_GB; diskGb++) {
      expect(startVisibilityTimeoutS(diskGb)).toBeGreaterThan(flatStart);
    }
  });
});

// ── 1b. THE STAGING CLONE FITS INSIDE THE START'S DEADLINE ──────────────────
//
// Sized from PAIRED data, not from a quoted outlier. main.go:2684 logs
// `backup uploaded (clone=%dms …)` for EVERY successful backup — the same
// `cp --reflink=always` of a sandbox rootfs on the same data root the staging clone
// runs on — and sandboxes.disk_gb says how big each one was. 533 such clones from
// node-1's journal over the 7 days to 2026-08-12, joined on sandbox id, give a worst
// case per size. Those are the first table below.
//
// The `slow backup reflink` line (main.go, `if cloneMs > 60000`) is NOT the source,
// and must not become it: at 60,000 ms it is exactly 3 s/GiB for a 20 GiB box, so
// every sample it shows is a violation of a 3 s/GiB budget by construction. Sizing a
// rate off a sample censored at that rate is how the previous draft got 3.
//
// THE SECOND TABLE IS THE REAL THING, measured since. Every `snap staged for upload`
// line the three prod hosts logged over the staging clone's whole production life
// (2026-08-12 13:39→17:19, n=55) — the clone this budget actually pays for, rather
// than its backup-shaped proxy. Both tables are asserted, because the proxy is the
// larger sample and the real one is the one that counts.

/** Worst measured backup clone per disk size, milliseconds. Excludes ONE sample —
 *  the 460,796 ms clone of a 20 GiB box at 2026-08-12 00:23:44, which overlapped a
 *  restoreClone reporting TOTAL=471,004 ms on the same host. That is a host-wide
 *  I/O stall with louder symptoms of its own, and no per-row rate can price it. */
const WORST_CLONE_MS_BY_DISK_GB: Record<number, number> = {
  4: 3_988,
  20: 75_831,
  40: 110_623,
  60: 30_930,
};
/** Worst measured STAGING clone per disk size, milliseconds (n=55, all three prod
 *  hosts, 2026-08-12). Nothing excluded. The 8 GiB row is the single 8 GiB sample
 *  and the only one above 4 s/GiB — 9.1 s/GiB — which is why this budget is
 *  additive on top of the start's flat 180 s rather than the whole answer. */
const WORST_STAGING_CLONE_MS_BY_DISK_GB: Record<number, number> = {
  8: 73_097,
  10: 9_840,
  20: 66_878,
  40: 27_663,
  60: 102_277,
};
/** "30-70 s on prod NVMe for an 8 GiB guest" — the POLICIES comment's own account
 *  of what a lifecycle command's own work costs, before any clone wait. */
const RESUME_WORST_S = 70;

describe("the start deadline covers the clone it may have to wait out", () => {
  test('the per-GiB budget is a CEILING over every measured backup clone', () => {
    // The re-derivation of the RATE in one assertion. At 3 s/GiB the 20 GiB row
    // fails — 60 s of budget against a 75.8 s observation — and 20 GiB is 223 of the
    // fleet's 335 live boxes, so that is not a corner.
    for (const [gb, ms] of Object.entries(WORST_CLONE_MS_BY_DISK_GB)) {
      const disk = Number(gb);
      expect(stageCloneBudgetS(disk),
        `${disk} GiB is budgeted ${stageCloneBudgetS(disk)}s against a measured ${ms / 1000}s clone — `
        + 'the budget is a coin-flip rather than a ceiling at this size')
        .toBeGreaterThanOrEqual(ms / 1000);
    }
    const worstRate = Math.max(...Object.entries(WORST_CLONE_MS_BY_DISK_GB)
      .map(([gb, ms]) => ms / 1000 / Number(gb)));
    expect(worstRate).toBeCloseTo(3.79, 2);              // the 20 GiB box, 75,831 ms
    expect(STAGE_CLONE_S_PER_GIB).toBeGreaterThanOrEqual(worstRate);
  });

  test('a start racing the WORST measured staging clone still has room to resume', () => {
    // The property that matters on this side, asserted against the clone that is
    // actually being waited for. loadAndResume fences first (awaitSnapStaging) and
    // only then does its own 30-70 s of work, so the deadline has to hold both.
    //
    // Past it the command is marked failed and reconciler.ts:3064 turns the
    // 'starting' row into failed-start + releaseCapacity + sandbox.delete — a
    // healthy sandbox's disk destroyed while its host was working correctly.
    for (const [gb, ms] of Object.entries(WORST_STAGING_CLONE_MS_BY_DISK_GB)) {
      const disk = Number(gb);
      const spare = startVisibilityTimeoutS(disk) - ms / 1000;
      expect(spare, `a ${disk} GiB start that waits out prod's worst measured staging clone `
        + `(${ms / 1000}s) has only ${spare}s left to actually resume the guest — past the `
        + 'deadline the row is reaped to failed-start AND sandbox.delete is enqueued')
        .toBeGreaterThanOrEqual(RESUME_WORST_S);
    }
    // The backup-clone table is the bigger sample; hold the same property there.
    for (const [gb, ms] of Object.entries(WORST_CLONE_MS_BY_DISK_GB)) {
      expect(startVisibilityTimeoutS(Number(gb)) - ms / 1000).toBeGreaterThanOrEqual(RESUME_WORST_S);
    }
  });

  test('it is a per-ROW budget, not a blanket bump of the flat start timeout', () => {
    // What a raised flat value would destroy. Handing every start the 100 GiB box's
    // headroom gives a 2 GiB box a deadline four times longer than anything it can
    // legitimately spend.
    const small = startVisibilityTimeoutS(2);
    const large = startVisibilityTimeoutS(100);
    expect(large - small).toBe(stageCloneBudgetS(100) - stageCloneBudgetS(2));
    expect(small, 'a 2 GiB box no longer fails loud in ~3 minutes').toBeLessThan(200);
    expect(large).toBeGreaterThan(small + 250);
  });

  test('the clone budget is bounded by the largest disk the API will accept', () => {
    // Same shape as hostPrefaultBudgetS's cap: linear, then flat. Without a cap a
    // corrupt disk_gb would mint a deadline no reconciler would ever reap, leaving
    // the sandbox stuck in 'starting' instead of failing loud.
    expect(stageCloneBudgetS(SANDBOX_MAX_DISK_GB)).toBe(STAGE_CLONE_CEILING_S);
    expect(stageCloneBudgetS(SANDBOX_MAX_DISK_GB * 100)).toBe(STAGE_CLONE_CEILING_S);
    // …and it rounds UP, never down: a fractional GiB must not be budgeted at zero.
    expect(stageCloneBudgetS(0.5)).toBe(STAGE_CLONE_S_PER_GIB * 1);
  });

  test('the stop is NOT charged for a clone it no longer takes', () => {
    // The regression this change exists to undo, from the CP side: while the clone
    // was inside the stop, the modal box's stop deadline was 365 s and its stop p50
    // was 28,959 ms. Both halves have to go together — a stop deadline that still
    // carries the clone is a stop that is probably still taking it.
    expect(stopVisibilityTimeoutS(4096)).toBe(285);
    expect(stopVisibilityTimeoutS(4096)).toBeLessThan(365);
  });
});

// ── 2. the enqueue path actually writes it ──────────────────────────────────

describe('enqueueHostCommand applies the per-row deadline', () => {
  test('sandbox.stop looks the guest up and queues the RAM-derived deadline', async () => {
    sbxRow = { ramMb: 16384, diskGb: 50 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    // ONE query — this runs on every stop, from ~10 call sites.
    expect(executes).toBe(1);
    expect(enqueued.visibilityTimeoutS).toBe(645);
    expect(enqueued.visibilityTimeoutS).toBeGreaterThan(hostBudgetS(16384));
  });

  // sandbox.start is a FRESH-TAP op, so its enqueue also runs the egress replay.
  // Handing it an explicit policy short-circuits that (the replay leaves an explicit
  // caller alone) and keeps these tests about the deadline; the extra `execute` it
  // still makes is the replay's own lookup, counted below.
  const startCmd = { hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.start', payload: { sandboxId: 'sbx_1', egress: { mode: 'allow_all' } } };

  test('sandbox.start looks the sandbox up and queues the DISK-derived deadline', async () => {
    sbxRow = { ramMb: 16384, diskGb: 50 };
    await enqueueHostCommand(startCmd);
    expect(executes).toBe(2);            // egress replay + the size lookup
    expect(lastQuery, 'the lookup does not SELECT disk_gb — the start would be budgeted from a '
      + 'column nobody read, which no arithmetic assertion in this file can detect').toContain('disk_gb');
    expect(enqueued.visibilityTimeoutS).toBe(380);
    // …and it really is the DISK that moves it, not the RAM.
    sbxRow = { ramMb: 512, diskGb: 50 };
    await enqueueHostCommand(startCmd);
    expect(enqueued.visibilityTimeoutS).toBe(380);
    sbxRow = { ramMb: 16384, diskGb: 2 };
    await enqueueHostCommand(startCmd);
    expect(enqueued.visibilityTimeoutS).toBe(188);
  });

  test('a start whose row has vanished gets the unknown-size deadline, not the flat one', async () => {
    // The failure direction that costs a customer their disk: 180 s flat next to a
    // clone prod has measured at 102 s.
    sbxRow = null;
    await enqueueHostCommand(startCmd);
    expect(enqueued.visibilityTimeoutS).toBe(580);
  });

  test('sandbox.pause too — it has no host handler yet, and must be sized when it grows one', async () => {
    sbxRow = { ramMb: 32768, diskGb: 100 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.pause', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1020);
  });

  test('a sandbox row that has vanished mid-flight gets the unknown-size deadline', async () => {
    sbxRow = null;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(1020);
  });

  test('a row with ram_mb but a NULL disk_gb still gets the generous clone budget', async () => {
    // disk_gb is NOT NULL today, but a partial read (a projection that drops it, a
    // legacy row) must degrade the same way an unreadable row does — generously.
    // The stop does not care; the START is the side that would be reaped short.
    sbxRow = { ramMb: 8192 };
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued.visibilityTimeoutS).toBe(405);
    await enqueueHostCommand(startCmd);
    expect(enqueued.visibilityTimeoutS).toBe(policyFor('sandbox.start').visibilityTimeoutS + STAGE_CLONE_CEILING_S);
  });

  test('a DB failure DEGRADES to the generous deadline — it does not fail the stop', async () => {
    // Opposite of the egress replay's fail-closed rule, on purpose: not knowing the
    // size costs crash-detection latency, whereas refusing to enqueue would fail a
    // user's stop (or strand a reaper's) on a transient blip.
    //
    // sandbox.start is NOT symmetric here and must not be made so: it is a fresh-TAP
    // op, so the egress replay reads first and PROPAGATES — a start that cannot
    // prove what policy to re-apply must not run at all. Its size lookup never gets
    // the chance to degrade.
    executeThrows = true;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.stop', payload: { sandboxId: 'sbx_1' } });
    expect(enqueued).not.toBeNull();
    expect(enqueued.visibilityTimeoutS).toBe(1020);
    expect(enqueueHostCommand(startCmd)).rejects.toThrow('connection reset');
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
    //
    // sandbox.archive is NO LONGER in this list. It ends in the same whole-rootfs
    // s3.Client.Upload as sandbox.backup and is bounded by the same UploadBudget,
    // so it takes the same size-derived deadline (S3_OFFLOAD_OPS) — see the test
    // below. The cost argument that keeps exec here does not reach it: prod ran
    // 2,494 archives in 30 days, about three an hour.
    for (const op of ['sandbox.exec', 'sandbox.snapshot']) {
      executes = 0; enqueued = null;
      await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op, payload: { sandboxId: 'sbx_1' } });
      expect(executes, `${op} must not query the sandbox row`).toBe(0);
      expect(enqueued.visibilityTimeoutS, op).toBe(policyFor(op).visibilityTimeoutS);
    }
  });

  test('sandbox.delete probes for volume mounts once and keeps the table value without one', async () => {
    // Its final volume commit runs inside the delete, so a sandbox with a
    // read/write mount gets more time; one without keeps the table deadline.
    executes = 0; enqueued = null;
    await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op: 'sandbox.delete', payload: { sandboxId: 'sbx_1' }, destroys: 'user_delete' as any });
    expect(executes).toBe(1);
    expect(enqueued.visibilityTimeoutS).toBe(policyFor('sandbox.delete').visibilityTimeoutS);
  });

  test('the upload ops DO take the size-derived deadline', async () => {
    // The pair that must not be reaped mid-upload. Both read the sandbox row;
    // neither keeps the flat table value once the row has a size to go on.
    for (const op of ['sandbox.backup', 'sandbox.archive']) {
      executes = 0; enqueued = null;
      await enqueueHostCommand({ hostId: 'h1', sandboxId: 'sbx_1', op, payload: { sandboxId: 'sbx_1' } });
      expect(executes, `${op} must size its deadline from the sandbox row`).toBeGreaterThan(0);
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

  test('pauseAndSave takes the FENCE inside the stop and the clone behind it', () => {
    // The pairing this file now budgets, in the only order that is correct.
    //
    // The fence acquire must be INSIDE the stop: once pauseAndSave returns, the CP
    // marks the row 'stopped' and may dispatch a /start, and a fence acquired later
    // (in the goroutine) would be found FREE by awaitSnapStaging — guest running,
    // clone about to read the live rootfs, torn manifest.
    //
    // The clone must be BEHIND it: taking it inside the stop is the 19x stop-latency
    // regression this budget split exists to undo, and if it ever moves back the
    // stop's own deadline has to grow the disk term again.
    const src = strippedSrc(PAUSE_GO);
    const spawn = src.indexOf('go func() {\n\t\t\tdefer mu.Unlock()');
    const fence = src.indexOf('fence := getSnapStagingLock(sandboxID)');
    const lock = src.indexOf('fence.Lock()');
    const stage = src.indexOf('stageSnapUnderFence(sandboxID, jailDirSnap, fence)');
    expect(spawn, 'could not find the upload goroutine').toBeGreaterThan(-1);
    expect(fence, 'pauseAndSave no longer acquires this sandbox\'s staging fence').toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(-1);
    expect(lock, 'the staging fence is acquired AFTER the upload goroutine is spawned — between the '
      + "stop returning and that goroutine running, the row is 'stopped', a /start is legal, and "
      + 'awaitSnapStaging finds the fence free').toBeLessThan(spawn);
    expect(stage, 'the upload goroutine no longer clones under the fence the stop acquired')
      .toBeGreaterThan(spawn);
    expect(src.indexOf('stageSnapForUpload(sandboxID, jailDirSnap)'),
      'the clone is taken inside the stop again — sandbox.stop pays for it and its deadline no '
      + 'longer covers it').toBe(-1);
  });

  test('loadAndResume is what waits for the clone — the reason start carries the budget', () => {
    // A budget on sandbox.start only makes sense while the start is the thing that
    // blocks. If the fence ever leaves loadAndResume, this term belongs somewhere
    // else (and the corruption #617 closed is back).
    const src = strippedSrc(PAUSE_GO);
    const wrapper = src.slice(src.indexOf('func loadAndResume('), src.indexOf('func loadAndResumeLocked('));
    expect(wrapper.length, 'loadAndResume wrapper not found in pause.go').toBeGreaterThan(100);
    expect(wrapper, 'loadAndResume must keep its lifecycle lock and delegate to the locked resume path')
      .toContain('return loadAndResumeLocked(sandboxID, egress)');
    expect(wrapper, 'loadAndResume must hold the lifecycle fence while the locked resume path runs')
      .toContain('unlock := lockSnapLifecycle(sandboxID)');
    const lifecycle = strippedSrc(join(HOST_AGENT_DIR, 'stop_snapshot_restore.go'));
    const fence = lifecycle.slice(lifecycle.indexOf('func lockSnapLifecycle('), lifecycle.indexOf('func snapshotRestoreJournalPath('));
    expect(fence, 'the lifecycle fence must acquire the same staging lock used by the stop clone')
      .toContain('mu := getSnapStagingLock(sandboxID)');
    expect(fence, 'the lifecycle fence must retain the staging lock until resume completes')
      .toContain('return mu.Unlock');
  });

  test('the migration poll waits out the clone too, on a running-migrate', () => {
    // Second place the clone moved into. migrateSandbox stops the sandbox and then
    // polls for THIS stop's refs; the clone now runs inside that window, so the
    // window has to cover it or the fast path loses to a timer and
    // crossHostTransferRefusal throws (there is no rsync on this fleet).
    const src = strippedSrc(join(import.meta.dir, 'migration.ts'));
    expect(src, 'the running-migrate refs poll no longer budgets the staging clone')
      .toContain('stageCloneBudgetS(sbx.diskGb)');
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
      + 'log left, re-read the note above STAGE_CLONE_S_PER_GIB before trusting it')
      .toContain('if cloneMs > 60000 {');
    // The staging clone's OWN measurement, which is what the second table in this
    // file is read off. Without this line nobody can check the budget against the
    // thing it budgets — which is how a spawn-clone figure ended up standing in for
    // it, 5x low at the median and 19.6x low at the tail.
    expect(strippedSrc(join(HOST_AGENT_DIR, 'snapupload_stage.go')),
      'the staging clone no longer logs its own duration')
      .toContain('snap staged for upload in %dms');
  });

  test('the largest disk the API accepts is still what the ceiling assumes', () => {
    // The unknown-size answer and the clamp are both SANDBOX_MAX_DISK_GB. Raising
    // the API cap without raising this hands a 200 GiB box a 100 GiB budget.
    // Only a disk that is a host file is cloned: a root-volume sandbox's disk
    // (up to ROOT_DISK_SCHEMA_MAX_GB) leaves nothing on the host to clone.
    const src = readFileSync(join(import.meta.dir, 'api/sandboxes.ts'), 'utf8');
    expect(src).toMatch(new RegExp(`const NON_ROOT_DISK_MAX_GB = ${SANDBOX_MAX_DISK_GB};`));
    expect(src).toMatch(/overDiskSchemaMax\(spec\.disk_gb, root\);/);
    expect(src).toMatch(/pastSchemaMax\(body, !!raw\.root_volume\);/);
    expect(src).toMatch(/const diskMax = overDiskSchemaMax\(body\.disk_gb, rootVol\);/);
  });

  test('every gated op is one the host can actually block in', () => {
    // pauseAndSave holds the prefault gate, and main.go reaches it from exactly one
    // op today. A new gated op added here without a host handler is harmless; a host
    // handler that starts blocking WITHOUT being listed here is the regression.
    expect([...PREFAULT_GATED_OPS].sort()).toEqual(['sandbox.pause', 'sandbox.stop']);
    for (const op of PREFAULT_GATED_OPS) {
      expect(policyFor(op).visibilityTimeoutS, `${op} must still have a table fallback`).toBe(120);
    }
    // Same rule for the fence. sandbox.resize_boot fences too and is deliberately
    // ABSENT: it has no POLICIES entry, so it takes the 1800 s DB default, and
    // listing it here would SHORTEN its deadline to 580 s at the ceiling.
    expect([...STAGE_FENCED_OPS]).toEqual(['sandbox.start']);
    expect(policyFor('sandbox.start').visibilityTimeoutS).toBe(180);
    expect(policyFor('sandbox.resize_boot').visibilityTimeoutS,
      'resize_boot grew a POLICIES entry — check it still outlives a staging clone, it fences too')
      .toBe(1800);
    // The two families must not overlap: one row read, one answer.
    for (const op of STAGE_FENCED_OPS) expect(PREFAULT_GATED_OPS.has(op)).toBe(false);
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
    // Whitespace-normalised. The property is that the converge sets 'stopped'
    // guarded on 'stopping'; how the statement happens to be wrapped across
    // lines is not that property, and pinning the literal made this go red when
    // a RETURNING clause was added so the transition could be settled. Same
    // reason db/lint-migrations.ts strips comments before matching.
    const flat = rec.replace(/\s+/g, ' ');
    expect(flat, "the stuck-stopping path no longer converges the row to 'stopped'")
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
