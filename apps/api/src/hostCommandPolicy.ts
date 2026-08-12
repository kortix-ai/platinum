// Per-op tunables for the host_commands queue.
//
// Two knobs per op:
//   visibilityTimeoutS — seconds after picked_at that the reconciler waits
//                        before marking an in_progress command failed (assumes
//                        agent crashed). Interactive ops need short timeouts
//                        so a stuck request fails-loud at 60s, not 30min.
//   maxAttempts        — how many times to re-enqueue on transient failure.
//                        User-semantic ops (exec) stay at 1 (let the caller
//                        retry). Side-effect-free idempotent ops get more.
//
// The DB column defaults (visibility_timeout_s=1800, max_attempts=1) are
// the safe fallback for any op not listed here.
//
// Research: research/postgres/02-job-queues-with-skip-locked.md

export interface OpPolicy {
  visibilityTimeoutS: number;
  maxAttempts: number;
}

const POLICIES: Record<string, OpPolicy> = {
  // ── interactive ops (user is waiting) ───────────────────────────
  'sandbox.exec':                 { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.read':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.write':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.files.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.run-code':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.get':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.put':            { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.list':           { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.mkdir':          { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.share.delete':         { visibilityTimeoutS: 60,  maxAttempts: 1 },

  // ── lifecycle (user is waiting, but slower) ─────────────────────
  // start/stop/pause/resume of an 8 GiB VM all run pauseAndSave or
  // loadAndResume, which clock 30-70 s on prod NVMe (memory snapshot +
  // disk write or restore + guest-ready wait). 60 s was inside that
  // window — the reconciler reaped in-flight commands as "host-agent
  // crash" and the user saw spurious failed/failed-start transitions.
  'sandbox.create':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.restore_clone':        { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.start':                { visibilityTimeoutS: 180, maxAttempts: 1 },
  // 120 s is the FLOOR for stop/pause, not the whole answer: enqueueHostCommand
  // replaces it per row with a deadline computed from the guest's RAM and its
  // rootfs size. See stopVisibilityTimeoutS below for why, and for the invariant
  // it holds against the host-agent's prefault budget.
  'sandbox.stop':                 { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.pause':                { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.resume':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.delete':               { visibilityTimeoutS: 120, maxAttempts: 2 }, // delete should keep trying
  'sandbox.fork':                 { visibilityTimeoutS: 180, maxAttempts: 1 },

  // ── volumes (transient virtio-blk races are common) ─────────────
  'volume.create':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.attach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.detach':                { visibilityTimeoutS: 60,  maxAttempts: 3 },
  'volume.delete':                { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── background / heavy ops (user is NOT waiting) ────────────────
  // Snapshot + restore: typical 8 GiB kortix clocks 30-90 s, but under
  // burst-load with the warm pool refilling a template in parallel we've
  // seen single snapshots stretch to 4m28s and the corresponding restore
  // to 5m09s. The reconciler at 300 s flipped these to "in_progress past
  // visibility_timeout, host-agent crash?" — sandbox got stuck in
  // 'resuming' forever even though the host eventually completed. 900 s
  // covers the worst observed × 1.5.
  'sandbox.snapshot':             { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.restore':              { visibilityTimeoutS: 900, maxAttempts: 1 },
  'sandbox.snapshot.delete':      { visibilityTimeoutS: 60,  maxAttempts: 2 },
  'sandbox.archive':              { visibilityTimeoutS: 1800, maxAttempts: 3 }, // S3 upload, flaky
  'sandbox.unarchive':            { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.backup':               { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.restore-from-backup':  { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.migrate':              { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.expose':               { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.unexpose':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.ssh-keys':             { visibilityTimeoutS: 60,  maxAttempts: 2 },

  // ── template builds (user is NOT waiting; the HOST is the authority) ─
  // A build's wall-clock on the host can legitimately run long: heavy apt/pip/
  // npm/chromium steps, a big mkfs.ext4 -d, AND — critically — SIGSTOP pauses
  // while co-resident guests boot (pauseBuildsForBoot, buildio.go), which freeze
  // the build with zero progress. The host self-enforces the real deadline on
  // ACTIVE (unpaused) time (buildActiveCeiling 45 min / buildWallCeiling 90 min)
  // and reports the outcome through /commands/complete, which is what flips the
  // template row ready/failed. So the CP visibility timeout MUST sit ABOVE the
  // host's wall ceiling — otherwise the reconciler's stuck-in_progress reaper
  // (reconciler.ts §3.1) marks the command 'failed' while the build is still
  // legitimately running (paused for boots), the host's later completion is
  // dropped as a duplicate, and the template wedges 'building' forever — exactly
  // the 2026-07-22 incident (host_command 'failed' at ~30 min while the row
  // stayed 'building' 8.5 h). 6000 s = 100 min clears buildWallCeiling (90 min)
  // with headroom.
  //
  // maxAttempts STAYS 1 HERE ON PURPOSE — do NOT raise it to add build retry.
  // This knob is also read by the reconciler's visibility-timeout reaper
  // (reconciler.ts §3.1); a >1 here would let it re-enqueue a build that is merely
  // PAUSED-for-boots and STILL RUNNING on the host → two builds racing the same
  // rootfs write. Build auto-retry IS implemented, but ONLY on an explicit host
  // 'failed' completion (the process has exited → no live writer) and classified
  // transient-vs-terminal — see buildRetry.ts + hosts.ts /commands/complete
  // (2026-07-24 18.9%-build-fail incident). The wedge-reaper (reconciler §3.15) is
  // the final backstop for a build whose completion is lost entirely.
  'template.build_from_image':    { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_spec':     { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_context':  { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.build_from_git':      { visibilityTimeoutS: 6000, maxAttempts: 1 },
  'template.patch':               { visibilityTimeoutS: 1800, maxAttempts: 1 },
  // Build cancel: SIGKILL the tracked build pgroup for a templateId. Fast +
  // idempotent (no live pgroup → 0 killed → still success), so a short timeout and
  // a couple of retries — a lost cancel must still reach the host to actually stop
  // the runaway build (the whole point).
  'template.build_cancel':        { visibilityTimeoutS: 60,   maxAttempts: 3 },

  // ── admin storage-purge ─────────────────────────────────────────
  // template.evict is a fast RemoveAll (targeted rootfs dir); retry a couple
  // times since it's idempotent and disk-reclaim is the whole point. cas.gc
  // walks the full cas-chunks store + fetches every live manifest from S3 —
  // multi-minute on a big host; one attempt (the daily sweep is the backstop).
  'template.evict':               { visibilityTimeoutS: 120,  maxAttempts: 2 },
  // template.materialize pre-assembles a template rootfs so the FIRST create on
  // a host doesn't pay for it inside a user's session (p50 11s, p95 13.6s). It
  // reflink-assembles ~20k chunks and may pull from S3 on a cold host, so it
  // gets a generous window; it is a pure no-op when the file already exists,
  // which makes retries free.
  'template.materialize':         { visibilityTimeoutS: 900,  maxAttempts: 2 },
  'cas.gc':                       { visibilityTimeoutS: 1800, maxAttempts: 1 },
};

export function policyFor(op: string): OpPolicy {
  return POLICIES[op] ?? { visibilityTimeoutS: 1800, maxAttempts: 1 };
}

// ── stop/pause: a deadline that is a function of the guest's RAM AND disk ────
//
// COUPLED FILES: hosts/host-agent/cmd/host-agent/pause.go, prefaultWaitBudget()
// (the RAM half) and snapupload_stage.go, stageSnapForUpload() (the disk half).
// Change one end of this and you must change the other. The invariant is stated
// and enforced below; hostCommandPolicy.stopVisibility.test.ts fails if it breaks.
//
// THE FAILURE MODE. A sandbox that was resumed from a stop-snap is restored with
// UFFD on-demand paging: cloud-hypervisor faults the guest's memory back in from
// the snapshot image in the background while the vCPUs already run. Stopping such
// a sandbox has to WAIT for that prefault to confirm before writing a new memory
// snapshot — snapshotting mid-prefault produces an image that restores a braindead
// guest. So pauseAndSave blocks on the marker for prefaultWaitBudget() before it
// degrades to a disk-only stop (which is safe, but throws the guest's RAM away).
//
// That wait is now sized by guest RAM: 45 s + 30 s/GiB, capped at 900 s, and the
// CAP is also what an UNKNOWN size gets (guessing small is the guess that discards
// RAM). A 32 GiB box can therefore legitimately sit inside a single sandbox.stop
// for 900 s of prefault wait plus the actual snapshot write on top.
//
// Meanwhile the reconciler (reconciler.ts §3.1) marks any in_progress command
// whose picked_at is older than visibility_timeout_s as 'failed' with
// "host-agent crash?". At a flat 120 s that verdict is WRONG for every stop whose
// prefault wait runs long, and being wrong is not cosmetic — three things follow:
//
//   1. the row goes terminal, so the host's REAL completion arrives at a finished
//      row and is dropped as a duplicate (api/hosts.ts, the origCmd.finishedAt
//      guard) — the state transition the stop earned is simply lost;
//   2. the guest is still ALIVE for the whole of that wait, so the stuck-transition
//      sweep (reconciler.ts §, state='stopping' + ping 'alive') enqueues a SECOND
//      sandbox.stop on top of the first;
//   3. the sandbox's own row is left to be guessed at by reapers rather than
//      converged by the completion that was thrown away.
//
// WHAT IT IS NOT, stated because an earlier draft of this file said otherwise and
// the claim was load-bearing in a test's failure message: a reaped stop does NOT
// end in the 24 h failed-start purge, and no customer data is deleted. Every
// writer of state='failed-start' is gated on a state a 'stopping' row is not in —
// reconciler.ts:528 and :619 on running/starting/resuming (and a lost host),
// :795 on running, :2710 on provisioning, :3064 and :3127 on starting/resuming,
// :3325 on restoring, api/hosts.ts:1390 on running, :1949 on
// running/starting/resuming. reconciler.ts:3049 says why in words: "Restricted to
// starting/resuming — a failed STOP can leave the guest alive, so stopping still
// truth-sources via ping." A 'stopping' row whose guest is gone converges to
// 'stopped' (reconciler.ts:3105); one the CP cannot reach at all waits out the
// ≥3 min cmd_settled fence and gets a SECOND sandbox.stop. So the real cost of an
// undersized deadline is a spurious 'failed' command, a lost completion, a few
// minutes stranded in 'stopping', and possibly a duplicate stop. That is worth
// fixing on its own; it is not worth overstating, and overstating it is how the
// previous attempt at this change lost its reviewer.
//
// THE INVARIANT: the control plane's deadline must be STRICTLY LATER than the
// host's own budget for the same guest, so the host always gets to finish (or to
// give up on its own terms and report the degrade) before the CP is allowed to
// call it a crash. We spend the host's budget plus STOP_WORK_SLACK_S, which is
// the 120 s the whole stop used to be allotted — that covers pauseAndSave's real
// work (memory snapshot + disk write, 30-70 s on prod NVMe for an 8 GiB guest)
// happening AFTER the wait, plus poll-to-execute lag and CP/host clock skew.
//
// …PLUS THE STAGING CLONE, which is a third thing inside the same window and the
// reason this file grew a second per-row term. pauseAndSave reflink-clones the
// rootfs + stop-snap SYNCHRONOUSLY — before the stop returns — so the async S3
// uploader reads an immutable tree instead of the live jaildir that a concurrent
// /start is free to rewrite underneath it (snapupload_stage.go). The 120 s above
// cannot absorb it on its own: 30-70 s of that is already spoken for by the
// memory snapshot.
//
// THE RATE IS DERIVED FROM PAIRED DATA, NOT FROM A QUOTED OUTLIER. An earlier
// draft sized this at 3 s/GiB from main.go's three 2026-08-11 figures (107,082 /
// 154,027 / 158,389 ms) on the stated assumption that they belonged to the 60 GiB
// rootfs the file sizes elsewhere. Sizes ARE recorded — main.go:2684 logs
// `backup uploaded (clone=%dms …)` on EVERY successful backup, and sandboxes.disk_gb
// says how big each one was. 533 such clones from node-1's journal over the 7 days
// to 2026-08-12, joined on sandbox id:
//
//   disk_gb   n    p50 ms   p95 ms     max ms  |  p95 s/GiB   max s/GiB
//         4  355    2,963    3,228      3,988  |      0.81        1.00
//        20  149   19,954   45,062    460,796  |      2.25       23.04
//        40   15   21,738  110,623    110,623  |      2.77        2.77
//        60   14   28,231   30,930     30,930  |      0.52        0.52
//
// Three things that changes. (a) The 60 GiB reference is the FASTEST per-GiB box
// on the host, not the slowest — the assumption the old rate rested on was
// backwards. (b) Cost is NOT proportional to size (4 GiB runs 0.74 s/GiB at p50,
// 20 GiB runs 1.00); this is a BUDGET scaled by the only per-row quantity that
// bounds how much data a clone can be asked to map, which is what buildio.go
// already says — cost is driven by CONCURRENT I/O, and an extent-count model of it
// was proposed and falsified by its own data. (c) The tail is what matters, and it
// is a 20 GiB tail — 223 of the fleet's 335 live boxes are 20 GiB.
//
// Sized at STOP_STAGE_S_PER_GIB = 4 by counting exceedances over those 533:
//
//   2 s/GiB → 18 clones over budget (3.38%)
//   3 s/GiB →  4 (0.75%) — 62,031 / 67,633 / 75,831 / 460,796 ms, all one 20 GiB box
//   4 s/GiB →  1 (0.19%) — only the 460,796 ms one
//   5 s/GiB →  1.  6 s/GiB → 1.   Past 4, more budget buys nothing.
//
// 4 is the knee: it turns the budget into a ceiling over every clone this fleet has
// recorded except one, and that one is not a size effect — the 460,796 ms clone
// (2026-08-12 00:23:44) overlapped a restoreClone that reported TOTAL=471,004 ms on
// the same host in the same minutes. That is a host-wide I/O stall, it already has
// louder symptoms than a stop deadline, and no per-row rate can price it.
//
// WHY THE OLD SAMPLE LOOKED SO MUCH WORSE: main.go:2641 only logs `slow backup
// reflink` above 60,000 ms, which for a 20 GiB box IS 3 s/GiB. Reading the rate off
// that line means reading it off exactly the samples that exceed it — every visible
// one is a violation by construction. The uncensored `clone=` line is the source of
// truth and the drift guard in hostCommandPolicy.stopVisibility.test.ts pins it.
//
// THE 345,753 ms FIGURE IS DELIBERATELY EXCLUDED, and this is where to say so
// rather than leave the next reader to re-derive 5.76 s/GiB from main.go:2599.
// It was a backup PAUSE, and cb993764 (#595) ends: "Suspected but NOT claimed as
// fixed: the earlier 345,753ms outage was almost certainly reflink-fallback AND
// contention together." #593 (56fb73e4) removed the silent byte-copy fallback, so
// the first half cannot recur under --reflink=always — which is exactly what the
// staging clone demands — and #595 bounded the second.
//
//   ramMb/diskGb unknown → 1420 s   512 MiB + 2 GiB → 188 s   8 GiB + 10 GiB → 445 s
//   4 GiB + 20 GiB       →  365 s   16 GiB + 50 GiB → 845 s   32 GiB + 100 GiB → 1420 s
//
// Note what this preserves: a 512 MiB box still fails loud in ~3 minutes. The long
// deadlines are bought only by the guests that can actually justify them, which is
// the entire reason this is per-row instead of one raised constant — raising
// STOP_WORK_SLACK_S to cover a 100 GiB clone would hand the same 400 s to a box
// whose whole stop is 8 s of clone.
//
// WHAT IT COSTS, since it is not free: the modal box (4 GiB RAM / 20 GiB disk)
// goes from a 285 s deadline to 365 s, so a host-agent that genuinely dies mid-stop
// is diagnosed 80 s later than before. sandbox.stop is not in reconcilableOps
// (command_recover.go), so that backstop does not apply to it. Accepted, because
// the consequence of the late diagnosis is bounded (see above — a few minutes in
// 'stopping', then 'stopped') while the consequence of the early one is calling a
// stop that SUCCEEDED a crash.
//
// WHAT THIS DOES NOT COVER, stated rather than implied: time spent QUEUED behind
// cloneGate on a host stopping many sandboxes at once. The fan-out case is the
// auto-stop sweep, whose UPDATE has no LIMIT (enforceIdleStop, reconciler.ts) — a
// drain is rate-limited to DRAIN_MIGRATIONS_PER_CYCLE=3 and migrates already-stopped
// rows. Queue depth is not a property of the row being stopped, so it cannot be
// priced here, and it got WORSE on purpose: the staging clone takes cloneGate as
// BACKGROUND (cap 4 / bgCap 3) so a burst of stops can never hold every slot from a
// user's create. That trade is argued at the gate itself; the summary is that a
// late stop costs minutes in 'stopping' while a starved create is a 20x median
// regression on someone who is waiting.
//
// THE ONE WAY TO BREAK THIS FROM OUTSIDE THE REPO: the host's ceiling is an
// operator knob, PT_PREFAULT_WAIT_MAX_S. Lowering it is safe (the CP deadline only
// gets more generous relative to it). RAISING it above PREFAULT_HOST_CEILING_S
// re-opens exactly the bug described above, because the CP has no way to learn the
// new value. If that knob is ever raised in production, this constant has to move
// with it.
export const PREFAULT_HOST_FLOOR_S = 45;      // pause.go: the 45s floor
export const PREFAULT_HOST_S_PER_GIB = 30;    // pause.go: 30s per GiB of guest RAM
export const PREFAULT_HOST_CEILING_S = 900;   // pause.go: the cap, AND the unknown-size answer
export const STOP_WORK_SLACK_S = 120;         // margin the CP holds on top of the host's budget
export const STOP_STAGE_S_PER_GIB = 4;        // 1 of 533 measured clones exceeds it; 5 and 6 exclude no more
export const SANDBOX_MAX_DISK_GB = 100;       // api/sandboxes.ts: disk_gb is validated to <= 100
export const STOP_STAGE_CEILING_S = STOP_STAGE_S_PER_GIB * SANDBOX_MAX_DISK_GB;

/** The host-agent's own prefault wait budget for a guest of `ramMb`, mirrored
 *  from prefaultWaitBudget() in hosts/host-agent/cmd/host-agent/pause.go.
 *  Rounded UP where Go's integer-nanosecond division rounds down, so this is
 *  never an under-estimate of what the host will actually wait. */
export function hostPrefaultBudgetS(ramMb: number | null | undefined): number {
  const ram = Number(ramMb);
  // Unknown/absent/garbage size gets the ceiling, the same answer the host gives
  // it. A vmEntry rebuilt by host recovery can carry ramMb 0, and a sandbox row
  // read that failed tells us nothing — neither is licence to assume "small".
  if (!Number.isFinite(ram) || ram <= 0) return PREFAULT_HOST_CEILING_S;
  const budget = Math.ceil(PREFAULT_HOST_FLOOR_S + (ram * PREFAULT_HOST_S_PER_GIB) / 1024);
  return Math.min(budget, PREFAULT_HOST_CEILING_S);
}

/** The staging reflink pauseAndSave takes before the stop returns, budgeted from
 *  the sandbox's rootfs size. Rounds the disk UP to whole GiB and clamps at the
 *  largest disk the API accepts, so a garbage disk_gb cannot mint a deadline no
 *  reconciler would ever reach — a stop stuck in 'stopping' for ever is the same
 *  class of bug as one reaped too early, just quieter. */
export function stopStageCloneBudgetS(diskGb: number | null | undefined): number {
  const disk = Number(diskGb);
  // Unknown/absent/garbage size gets the ceiling, exactly as the RAM half does:
  // guessing small here is guessing that a stop which is still cloning has
  // crashed, and that verdict costs a lost completion and a duplicate stop.
  if (!Number.isFinite(disk) || disk <= 0) return STOP_STAGE_CEILING_S;
  return Math.min(STOP_STAGE_S_PER_GIB * Math.ceil(disk), STOP_STAGE_CEILING_S);
}

/** Visibility timeout for sandbox.stop / sandbox.pause on a guest of `ramMb` with
 *  a `diskGb` rootfs. Strictly greater than hostPrefaultBudgetS(ramMb) by
 *  construction, and greater again by the clone the host takes inside the same
 *  command. */
export function stopVisibilityTimeoutS(
  ramMb: number | null | undefined,
  diskGb: number | null | undefined,
): number {
  return hostPrefaultBudgetS(ramMb) + STOP_WORK_SLACK_S + stopStageCloneBudgetS(diskGb);
}

// ── Spawn deadline (sandbox.create AND sandbox.restore_clone) ───────────────
//
// Both arms of the spawn enqueue in api/sandboxes.ts pull a chunked template
// through the CAS pipeline and then reflink a rootfs, so both are sized from the
// template's CAS bytes at a conservative 5 MiB/s with 60 s of startup headroom
// and the op table's 180 s as a floor.
//
// IT IS ONE FUNCTION BECAUSE IT WAS ONCE ONE BRANCH, and the branch is the bug.
// The sizing was written for the cold arm and gated on `!useRestore`, so
// restore_clone kept the flat 180 s from POLICIES above. Prod 2026-08-09 →
// 2026-08-12: 31 CONSECUTIVE restore_clone commands, 0 done (35 failures in all since
// 08-09; four of them predate the last successes at 13:59 and 14:06 that day), every one reaped at
// 180-203 s with "[reconcile: in_progress past visibility_timeout, host-agent
// crash?]" — while sandbox.create for the SAME template (tpl_01KZQFF8GS…,
// 20 GiB CAS / 50 GiB rootfs) ran 5/7 on this template — and fleet-wide, every op given the
// size-derived deadline ran 293/298 since 08-09 — from this exact
// formula. The host had not crashed: node-1's journal shows those clones
// finishing at 112-512 s and reporting `running`, by which time the reconciler
// had already stamped deleted_at and enqueued sandbox.delete.
//
// WHY NOT disk_gb, which is the rootfs the warm arm actually reflinks (50 GiB
// vs the 20 GiB it materializes): the same 5 MiB/s rate over 50 GiB mints a
// 2.9-hour deadline, and the clone this has to cover is O(concurrent I/O) rather
// than O(size) — buildio.go's cloneGate comment makes that argument from
// measurement, and hostCommandPolicy's own STOP_STAGE_S_PER_GIB derivation
// records an extent-count model of the same cost being proposed and FALSIFIED
// by its own data. So this is a budget keyed to the one per-row quantity that
// bounds how much data a spawn can be asked to move, not a prediction of the
// clone. At 20 GiB it returns 4156 s, ~8x the worst clone yet observed.
//
// The direction of the remaining error is chosen: sandbox.create and
// sandbox.restore_clone are both absent from reconcilableOps (host-agent
// command_recover.go), so an agent that genuinely dies mid-spawn strands the row
// in 'provisioning' until this deadline. That is the price already paid by the
// cold arm at this same number for this same template. Being late to call a dead
// agent dead costs minutes in 'provisioning'; being early costs a healthy,
// running VM that the CP deletes out from under the customer.
export const SPAWN_MATERIALIZE_BYTES_PER_S = 5 * 1024 * 1024;
export const SPAWN_STARTUP_HEADROOM_S = 60;

/** Visibility timeout for a spawn command whose template carries CAS metadata.
 *  `undefined` when the template has none — the caller then leaves the op
 *  table's flat value in place, which is what legacy host-pinned templates
 *  (no manifest, no size) have always had. */
export function spawnVisibilityTimeoutS(
  totalSizeBytes: number | null | undefined,
): number | undefined {
  const sizeBytes = Number(totalSizeBytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return undefined;
  const estS = SPAWN_STARTUP_HEADROOM_S + Math.ceil(sizeBytes / SPAWN_MATERIALIZE_BYTES_PER_S);
  return Math.max(POLICIES['sandbox.create'].visibilityTimeoutS, estS);
}

/** Ops whose host-side handler can block on the UFFD prefault gate, and which
 *  therefore get the RAM-derived deadline instead of the flat table value.
 *
 *  sandbox.stop is the live one: main.go's `case "sandbox.stop"` is the only
 *  caller of pauseAndSave. sandbox.pause has no host handler today (POST
 *  /:id/pause enqueues sandbox.stop), and is listed so that the day it grows one
 *  it is already sized correctly rather than reaped at 120 s. */
export const PREFAULT_GATED_OPS = new Set(['sandbox.stop', 'sandbox.pause']);

// ── Fresh-TAP classification ────────────────────────────────────────────────
//
// An op is FRESH-TAP when the host creates (or tears down and re-creates) the
// sandbox's TAP device before the guest runs. teardownTAP deletes the
// per-sandbox nft chain along with the interface, so the stored egress policy
// has to ride ALONG WITH the command or the sandbox comes back with wide-open
// egress while the control plane still reports it locked down (FMEA G5). It
// must travel IN the command, not in a follow-up one: the host applies the
// policy to the TAP before cloud-hypervisor is launched, and a second command
// would leave the guest unfiltered for the width of its own boot.
//
// Rather than have each call site remember, `enqueueHostCommand` consults this
// map on every enqueue and splices the sandbox's stored policy in itself. Two
// properties make that safe to rely on:
//
//   1. This map is EXHAUSTIVE over every op the control plane enqueues, and
//      hostCommandPolicy.freshtap.test.ts fails if a new `op:` literal appears
//      at an enqueueHostCommand call site without an entry here. Adding a
//      fresh-TAP op without wiring the policy is a test failure, not a silent
//      production hole.
//   2. An op that is NOT in the map is treated as fresh-TAP. That is the
//      fail-closed default: an unnecessary `egress` field is inert on the host
//      (the payload structs ignore unknown JSON keys), a missing one is a live
//      security hole.
export type TapClass = 'fresh-tap' | 'no-tap';

export const OP_TAP_CLASS: Record<string, TapClass> = {
  // ── fresh TAP: the guest comes up behind an interface with no nft chain ──
  // startVM → setupTAP (cold boot)
  'sandbox.create':               'fresh-tap',
  // restoreClone → setupTAPDetached (warm fork off a snapshot template)
  'sandbox.restore_clone':        'fresh-tap',
  // loadAndResume → teardownTAP + setupTAP (stop-snap resume)
  'sandbox.start':                'fresh-tap',
  // restoreVM → teardownTAP + setupTAP (in-place snapshot restore)
  'sandbox.restore':              'fresh-tap',
  // restoreVM(clone) → setupTAP on a freshly allocated IP (clone AND fork —
  // /fork enqueues sandbox.clone once its snapshot lands)
  'sandbox.clone':                'fresh-tap',
  // startVM off the preserved overlay (resize = cold restart)
  'sandbox.resize_boot':          'fresh-tap',
  // startVM off the restored rootfs, frequently on a DIFFERENT host
  'sandbox.restore_from_backup':  'fresh-tap',
  // Spelling drift, listed so neither form can end up unclassified: the
  // queue-policy table above says 'sandbox.restore-from-backup' (hyphens) while
  // every enqueue site and the host-agent's switch use underscores. The
  // underscore form is the one that actually travels; the hyphenated entry in
  // POLICIES is dead (its values happen to equal the defaults, which is why it
  // has never shown up as a bug).
  'sandbox.restore-from-backup':  'fresh-tap',
  // No host-agent handler today (/pause and /resume enqueue sandbox.stop and
  // sandbox.start). Classified fresh-tap anyway: if either ever grows one it
  // will boot a guest, and the fail-closed answer costs nothing meanwhile.
  'sandbox.resume':               'fresh-tap',
  'sandbox.fork':                 'fresh-tap',

  // ── no TAP is created: nothing to re-apply ──
  'sandbox.stop':                 'no-tap',   // tears the TAP down; the next start rebuilds it
  'sandbox.pause':                'no-tap',
  'sandbox.delete':               'no-tap',
  'sandbox.delete_dir':           'no-tap',
  'sandbox.archive':              'no-tap',
  // Extracts the tarball only. The chained sandbox.start does the booting and
  // carries the policy.
  'sandbox.unarchive':            'no-tap',
  'sandbox.backup':               'no-tap',
  'sandbox.snapshot':             'no-tap',
  'sandbox.snapshot.delete':      'no-tap',
  'snapshot.delete':              'no-tap',
  'sandbox.transfer':             'no-tap',
  'sandbox.fetch_snap':           'no-tap',
  'sandbox.warm_chunks':          'no-tap',
  'sandbox.migrate':              'no-tap',   // CP-orchestrated; the target boot is a sandbox.start
  // This op IS the policy application, against the live TAP of a running
  // sandbox. Splicing a stored copy into it would fight the payload.
  'sandbox.egress_policy':        'no-tap',
  'sandbox.exec':                 'no-tap',
  'sandbox.run-code':             'no-tap',
  'sandbox.files.read':           'no-tap',
  'sandbox.files.write':          'no-tap',
  'sandbox.files.list':           'no-tap',
  'sandbox.files.delete':         'no-tap',
  'sandbox.files.mkdir':          'no-tap',
  'sandbox.share.get':            'no-tap',
  'sandbox.share.put':            'no-tap',
  'sandbox.share.list':           'no-tap',
  'sandbox.share.mkdir':          'no-tap',
  'sandbox.share.delete':         'no-tap',
  'sandbox.expose':               'no-tap',
  'sandbox.unexpose':             'no-tap',
  'sandbox.ssh-keys':             'no-tap',

  // ── host-scoped ops: no sandbox at all (sandboxId is null) ──
  'template.snapshot':            'no-tap',
  'template.build_from_image':    'no-tap',
  'template.build_from_spec':     'no-tap',
  'template.build_from_context':  'no-tap',
  'template.build_from_git':      'no-tap',
  'template.build_cancel':        'no-tap',
  'template.patch':               'no-tap',
  'template.chunkify':            'no-tap',
  'template.evict':               'no-tap',
  'template.materialize':         'no-tap',
  'template.drop_snapshot':       'no-tap',
  'template.boot_test':           'no-tap',
  'cas.gc':                       'no-tap',
  'volume.create':                'no-tap',
  'volume.attach':                'no-tap',
  'volume.detach':                'no-tap',
  'volume.delete':                'no-tap',
};

/** True when `op` hands the sandbox a TAP with no nft chain on it. Unknown ops
 *  answer true — see the fail-closed note on OP_TAP_CLASS. */
export function isFreshTapOp(op: string): boolean {
  return (OP_TAP_CLASS[op] ?? 'fresh-tap') === 'fresh-tap';
}

import { ulid } from 'ulid';
import { sql } from 'drizzle-orm';
import { db } from './db/client';
import { hostCommands } from './db/schema';
import { wakeHost } from './commandWake';
import { egressPayload } from './api/network';
import { SECRETS_WIRE_VERSION } from './orgSecrets/lease';

// Centralised host_command enqueuer. Use this instead of direct
// db.insert(hostCommands).values({...}) so the per-op visibility/retry
// policy is applied consistently. Accepts an optional `tx` (Drizzle
// transaction) — sites doing transactional spawn (POST /v1/sandboxes)
// pass it so the command lands atomically with the sandbox row.
export interface EnqueueArgs {
  hostId: string;
  sandboxId?: string | null;
  op: string;
  payload: unknown;
  // Override defaults if a caller needs custom policy (e.g. a one-shot
  // admin op that should retry more aggressively). Usually unused.
  visibilityTimeoutS?: number;
  maxAttempts?: number;
}

/**
 * Splice the sandbox's stored egress policy into a fresh-TAP command payload.
 *
 * This is the ONE place the replay happens. Every path that hands a sandbox a
 * new TAP — start, resume, in-place restore, clone, fork, resize, unarchive's
 * chained start, restore-from-backup, cross-host migration and its rollback,
 * and the reconciler's retries of all of the above — goes through
 * enqueueHostCommand, so none of them can omit it.
 *
 * The read is a primary-key lookup on the row we are already writing a command
 * for, and it runs on the caller's connection (`tx` when the enqueue is
 * transactional, so a create that inserted the sandbox row moments earlier in
 * the same transaction sees its own policy). A caller that already put `egress`
 * in the payload is left alone: POST /v1/sandboxes applies the request's policy
 * at create time and its bytes are authoritative.
 *
 * What travels is the EFFECTIVE policy — the stored (tenant) policy with the
 * transform rules of the sandbox's live org-secret bindings merged in. Those
 * rules are derived here, at push time, and are stored nowhere; see the
 * ownership note in api/network.ts. That is what makes a bind survive a tenant
 * policy edit, and what arms a sandbox that was bound while it was still coming
 * up. Only sandboxes that HAVE a stored policy pay the extra read: egressPayload
 * short-circuits on null before it asks about bindings.
 *
 * Failures propagate. A start that cannot prove what policy to re-apply must
 * not proceed as if there were none — the whole failure mode being fixed here
 * is "came back open, and nothing said so".
 */
async function withEgressReplay(dbOrTx: any, args: EnqueueArgs): Promise<unknown> {
  const payload = args.payload;
  if (!args.sandboxId) return payload;                                  // host-scoped op
  if (!isFreshTapOp(args.op)) return payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const rows = await dbOrTx.execute(sql`
    SELECT s.metadata,
           h.secret_policy_v AS "secretPolicyV",
           EXISTS (
             SELECT 1 FROM sandbox_secret_bindings b
              WHERE b.sandbox_id = s.id AND b.revoked_at IS NULL
           ) AS "hasLiveSecrets"
      FROM sandboxes s
      LEFT JOIN hosts h ON h.id = ${args.hostId}
     WHERE s.id = ${args.sandboxId}
     LIMIT 1
  `);
  const target = (rows as any[])[0];
  if (target?.hasLiveSecrets && Number(target.secretPolicyV ?? 0) < SECRETS_WIRE_VERSION) {
    throw new Error(
      `refusing ${args.op} for ${args.sandboxId} on host ${args.hostId}: `
      + `live org-secret bindings require secret_policy_v >= ${SECRETS_WIRE_VERSION}`,
    );
  }
  if ((payload as Record<string, unknown>).egress != null) return payload; // caller was explicit
  const meta = target?.metadata;
  const eg = await egressPayload(args.sandboxId, { metadata: meta }, dbOrTx);
  return Object.keys(eg).length ? { ...(payload as Record<string, unknown>), ...eg } : payload;
}

/**
 * Per-row visibility timeout for the prefault-gated ops (stop/pause).
 *
 * Centralised here for the same reason the egress replay is: sandbox.stop is
 * enqueued from ~10 places — POST /:id/stop, POST /:id/pause, migrateSandbox's
 * source-side stop, the admin host-drain, the auto-stop reaper, the suspension
 * cleanup, and four reconciler convergence paths — and a fix that each of them
 * had to remember is a fix that the eleventh call site silently won't have.
 *
 * The read is a primary-key lookup on the sandbox we are already queueing a
 * command for, and it happens only for these two ops, so no hot path (exec,
 * files, run-code) grows a query.
 *
 * Failure DEGRADES, it does not propagate — the opposite of withEgressReplay,
 * deliberately. There, not knowing the policy means booting a sandbox open, so
 * refusing to enqueue is the safe answer. Here, not knowing the size costs only
 * crash-detection latency, while refusing to enqueue would fail a user's stop (or
 * strand a reaper's) on a transient DB blip. So an unreadable row falls back to
 * the unknown-size deadline, which is the most generous one — never a short one
 * that could reap a live host.
 */
async function prefaultAwareVisibilityS(dbOrTx: any, sandboxId: string): Promise<number> {
  try {
    // Both sizes in ONE read: the deadline covers the prefault wait (ram_mb) and
    // the staging clone (disk_gb), and a second round trip per stop would buy
    // nothing on a primary-key lookup we are already making.
    const rows = await dbOrTx.execute(sql`
      SELECT ram_mb AS "ramMb", disk_gb AS "diskGb" FROM sandboxes WHERE id = ${sandboxId} LIMIT 1
    `);
    const row = (rows as any[])[0];
    return stopVisibilityTimeoutS(row?.ramMb, row?.diskGb);
  } catch (e: any) {
    // Say so. A degrade that is silent is a degrade nobody fixes: if this query
    // ever breaks outright (renamed column, permissions) every stop would quietly
    // take the 1420 s deadline and crash detection on stop would be dead without
    // a single symptom.
    console.warn(`[enqueue] ram_mb/disk_gb lookup failed for ${sandboxId}, using the unknown-size stop deadline: ${e?.message ?? e}`);
    return stopVisibilityTimeoutS(null, null);   // unknown size → the ceiling-based deadline
  }
}

export async function enqueueHostCommand(args: EnqueueArgs, tx?: any): Promise<string> {
  const id = `cmd_${ulid()}`;
  const policy = policyFor(args.op);
  const dbOrTx = tx ?? db;
  const payload = await withEgressReplay(dbOrTx, args);
  // An explicit caller value always wins; only the table default is superseded.
  let visibilityTimeoutS = args.visibilityTimeoutS ?? policy.visibilityTimeoutS;
  if (args.visibilityTimeoutS === undefined && args.sandboxId && PREFAULT_GATED_OPS.has(args.op)) {
    visibilityTimeoutS = await prefaultAwareVisibilityS(dbOrTx, args.sandboxId);
  }
  await dbOrTx.insert(hostCommands).values({
    id,
    hostId: args.hostId,
    sandboxId: args.sandboxId ?? null,
    op: args.op,
    payload,
    status: 'pending',
    visibilityTimeoutS,
    maxAttempts:        args.maxAttempts        ?? policy.maxAttempts,
  });
  // Wake any host long-polling for work — but ONLY when the row is already VISIBLE to
  // a reader. With no transaction the INSERT above autocommits, so a woken host will
  // find it. Inside a caller's transaction the row stays invisible until COMMIT, and a
  // wakeup fired here would be CONSUMED before the data exists: the waiter claims
  // nothing, re-arms, and the now-committed command waits out a whole new window. That
  // is a lost wakeup, not a late one, and it is the "random 30s create" failure shape
  // this system has been bitten by before.
  //
  // So transactional callers own their own signal and must call wakeHost() AFTER the
  // transaction commits. Five call sites do this today (sandbox create, seedBaker's
  // builder spawn, and three reconciler paths); commandWakeCoverage.test.ts fails if a
  // sixth appears without one.
  //
  // Fire-and-forget by construction (see commandWake.ts): the command is already
  // durable, and a missed wakeup costs one wait window of latency, never a command.
  if (!tx) wakeHost(args.hostId);
  return id;
}
