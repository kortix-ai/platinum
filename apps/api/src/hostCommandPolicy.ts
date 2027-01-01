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

  // ── lifecycle (user is waiting, but slower) ─────────────────────
  // start/stop/pause/resume of an 8 GiB VM all run pauseAndSave or
  // loadAndResume, which clock 30-70 s on prod NVMe (memory snapshot +
  // disk write or restore + guest-ready wait). 60 s was inside that
  // window — the reconciler reaped in-flight commands as "host-agent
  // crash" and the user saw spurious failed/failed-start transitions.
  // RE-DERIVED FROM MEASUREMENT, 2026-08-13. The flat 180 s here was never a
  // measured spawn duration — it was the lifecycle number above, reused. Over the
  // preceding 14 days of prod host_commands: sandbox.create ran 1197 done with
  // p50 4.0 s, p90 83.3 s, p99 746.4 s and a MAXIMUM SUCCESSFUL RUN OF 1987.1 s;
  // restore_clone ran 12 done with p50 352.5 s and a maximum of 865.1 s. So the
  // old deadline sat 11x below a duration we have repeatedly measured SUCCEEDING,
  // and every command it cut was force-failed by us and read downstream as a host
  // failure (reconcileProvisioningRows). 2400 s is the measured 1987 s worst
  // success plus ~20% headroom.
  //
  // These are only the FLOOR: spawnVisibilityTimeoutS below sizes the real budget
  // from the template's CAS bytes when the template has them. The floor is what
  // legacy templates with no manifest get, and it is what 25 of the last 3 days'
  // spawns actually ran under. The direction of the remaining error is chosen and
  // unchanged: being late to call a dead agent dead costs a capacity hold in
  // 'provisioning'; being early used to cost a running VM.
  'sandbox.create':               { visibilityTimeoutS: 2400, maxAttempts: 1 },
  'sandbox.restore_clone':        { visibilityTimeoutS: 2400, maxAttempts: 1 },
  // 180 s is the BASE for start, not the whole answer: enqueueHostCommand adds a
  // per-row allowance for the stop-snapshot clone this start may have to wait out
  // (loadAndResume fences on it — awaitSnapStaging, pause.go). See
  // startVisibilityTimeoutS below, and note which way this one fails: a reaped
  // start becomes failed-start + sandbox.delete, not a row that converges.
  'sandbox.start':                { visibilityTimeoutS: 180, maxAttempts: 1 },
  // 120 s is the FLOOR for stop/pause, not the whole answer: enqueueHostCommand
  // replaces it per row with a deadline computed from the guest's RAM. See
  // stopVisibilityTimeoutS below for why, and for the invariant it holds against
  // the host-agent's prefault budget.
  'sandbox.stop':                 { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.pause':                { visibilityTimeoutS: 120, maxAttempts: 1 },
  'sandbox.resume':               { visibilityTimeoutS: 180, maxAttempts: 1 },
  'sandbox.delete':               { visibilityTimeoutS: 120, maxAttempts: 2 }, // delete should keep trying
  'sandbox.fork':                 { visibilityTimeoutS: 180, maxAttempts: 1 },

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
  'sandbox.push_snap':            { visibilityTimeoutS: 300,  maxAttempts: 2 }, // hands the push to the background path; answers fast
  'sandbox.unarchive':            { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.backup':               { visibilityTimeoutS: 1800, maxAttempts: 3 },
  'sandbox.restore-from-backup':  { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.migrate':              { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'sandbox.expose':               { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.unexpose':             { visibilityTimeoutS: 60,  maxAttempts: 1 },
  'sandbox.grow_disk':            { visibilityTimeoutS: 120, maxAttempts: 1 }, // diskGrow.ts; re-sent by the reconciler
  // GET /:id/network/blocked: a read of the host's in-memory denial buffer.
  // The caller waits ~5 s; a lost delivery is the caller's retry, never ours.
  'sandbox.egress_blocked':       { visibilityTimeoutS: 30,  maxAttempts: 1 },
  'sandbox.kortix_relay_binding': { visibilityTimeoutS: 5, maxAttempts: 1 },
  // liveResize.ts. The user IS waiting (LIVE_RESIZE_WAIT_MS), but the op is not
  // idempotent from the control plane's side, so it is never redelivered: a
  // retry is the caller's, with a fresh claim. 300 s clears the host's own
  // budget: a memory shrink settles for up to 3 min (15 s + 1 s per GiB
  // removed, live_resize.go liveResizeShrinkSettle) plus three 30 s ch-remote
  // deadlines. Kept under LIVE_RESIZE_STALE_MIN so a claim is never declared
  // abandoned while its command can still report.
  'sandbox.resize_live':          { visibilityTimeoutS: 300, maxAttempts: 1 },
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
  // template.evict removes one template rootfs dir; retry a couple times since
  // it's idempotent and disk-reclaim is the whole point. With
  // flags.template_eviction_serialized it first waits, up to 100 s, for a CAS
  // materialization writing that dir (under this 120 s visibility). cas.gc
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

  // ── volumes v1 (contract section 5) ──────────────────────────────
  // One attempt each: every op is idempotent on the host (mount on mount id +
  // generation, commit on a host-minted commit id), and the CP is the one that
  // decides whether to try again. mkempty is a pure function of its size and
  // may run twice.
  'volume.mount':                 { visibilityTimeoutS: 120,  maxAttempts: 1 },
  'volume.unmount':               { visibilityTimeoutS: 300,  maxAttempts: 1 },
  'volume.commit':                { visibilityTimeoutS: 300,  maxAttempts: 1 },
  'volume.pull':                  { visibilityTimeoutS: 300,  maxAttempts: 1 },
  // A drive-mode mount catching up with head (vol/driveSync.ts). The next
  // head move or the minute reconcile sends another.
  //
  // sync and logapply get a second attempt: both die with the agent process,
  // and a restarted agent should just run them again (releasePreviousAgentClaims
  // re-queues while attempts remain) rather than fail them and leave the mount
  // behind head until the minute reconcile. Re-running is safe: a sync reads
  // the newest head when it runs, adopts each file before renaming it in, and a
  // cut-short one is continued by the next; logapply applies an entry only where
  // the guest still holds the version its chain started from, so entries
  // already applied are left alone. A second copy arriving while one runs is
  // coalesced on the host.
  'volume.sync':                  { visibilityTimeoutS: 300,  maxAttempts: 2 },
  // A drive mount applying another writer's change log entries (vol/driveLog.ts).
  // Advisory: the next append, or volume.sync, covers one that never ran.
  'volume.logapply':              { visibilityTimeoutS: 120,  maxAttempts: 2 },
  // A merge is not re-queued as sent: its payload pins the head it merges
  // onto, and a second attempt would also have the visibility reaper re-run a
  // merge past its deadline on the same deadline instead of failing it so the
  // next dispatch doubles it (mergeVisibilityTimeoutS). One that died with the
  // agent is failed, and its jobs go straight back to the FIFO
  // (vol/hostApi.ts afterVolCommandsDiedWithAgent). A merge that is making
  // progress extends its own deadline (vol/hostApi.ts hostExtendMerge), so
  // this and mergeVisibilityTimeoutS bound how long one may go without any.
  'volume.gateway.merge':         { visibilityTimeoutS: 600,  maxAttempts: 1 },
  'volume.gateway.subimage':      { visibilityTimeoutS: 1800, maxAttempts: 1 },
  'volume.gateway.mkempty':       { visibilityTimeoutS: 600,  maxAttempts: 2 },
  // Format 1 to 2 (vol/convert.ts): re-chunks a head image, writing no
  // commit. One attempt: a conversion that died is started again by the
  // caller and resumes from what the host stored (volgw/convert.go).
  'volume.gateway.convert':       { visibilityTimeoutS: 14400, maxAttempts: 1 },
  // A redaction (vol/redact.ts): reads every version made since the oldest
  // redacted one and scrubs the free units. One attempt: a failed one is
  // recorded on the redaction, and its caller asks again.
  'volume.gateway.redact':        { visibilityTimeoutS: 3600, maxAttempts: 1 },
  'volume.gateway.mkrootfs':      { visibilityTimeoutS: 1800, maxAttempts: 2 },
  // Copies a silent writer's fast-acked blocks from L2 to S3; the reconciler
  // sends another if this one never finishes.
  'volume.flush_l2':              { visibilityTimeoutS: 600,  maxAttempts: 1 },
  // Shared volumes (vol/sharedfs.ts): share.attach waits for the host's
  // client mount before the guest mount.
  'volume.share.attach':          { visibilityTimeoutS: 180,  maxAttempts: 1 },
  'volume.share.detach':          { visibilityTimeoutS: 120,  maxAttempts: 1 },
  // P4 prewarm (vol/prewarm.ts): advisory; the host bounds a run at 5 minutes.
  'volume.prewarm':               { visibilityTimeoutS: 420,  maxAttempts: 1 },
  'volume.index':                 { visibilityTimeoutS: 120,  maxAttempts: 1 },
  // A live mount's bounded RPO changed (vol/rpoOverride.ts): one state write.
  'volume.rpo':                   { visibilityTimeoutS: 60,   maxAttempts: 2 },
  // A live mount of a volume flipped to format 2 commits format 2 from its
  // next commit (vol/convert.ts): waits for the commit in flight, then one
  // state write.
  'volume.format':                { visibilityTimeoutS: 120,  maxAttempts: 3 },
  // Read-only: does the host still hold a mount (vol/rootVolume.ts
  // settleStrandedRootMount). The caller waits seconds, then decides alone.
  'volume.status':                { visibilityTimeoutS: 60,   maxAttempts: 1 },
  // An operator drops an unflushed or lost mount generation's local state
  // (vol/discardMount.ts). It waits for a commit try in flight on that
  // generation to end; once is enough (a missing generation answers done).
  'volume.discard':               { visibilityTimeoutS: 600,  maxAttempts: 1 },
};

export function policyFor(op: string): OpPolicy {
  return POLICIES[op] ?? { visibilityTimeoutS: 1800, maxAttempts: 1 };
}

// ── stop/pause: a deadline that is a function of the guest's RAM ─────────────
//
// COUPLED FILE: hosts/host-agent/cmd/host-agent/pause.go, prefaultWaitBudget().
// Change one end of this and you must change the other. The invariant is stated
// and enforced below; hostCommandPolicy.stopVisibility.test.ts fails if it breaks.
//
// IT USED TO HAVE A DISK TERM TOO, and that term has MOVED to sandbox.start
// rather than being deleted — see startVisibilityTimeoutS below. pauseAndSave
// took the upload's reflink clone synchronously, so the stop's deadline had to
// cover it; the clone now runs behind the stop under the /start fence, so the
// stop's own work is exactly what it was before that change and its deadline is
// exactly what it was too. Anything disk-sized appearing on this side again means
// the host moved the clone back inside the command.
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
//   ramMb unknown → 1020 s   512 MiB → 180 s   4 GiB → 285 s
//   8 GiB → 405 s            16 GiB  → 645 s   32 GiB → 1020 s
//
// Note what this preserves: a 512 MiB box still fails loud in ~3 minutes. The long
// deadlines are bought only by the guests that can actually justify them, which is
// the entire reason this is per-row rather than one raised constant.
//
// THE ONE WAY TO BREAK THIS FROM OUTSIDE THE REPO: the host's ceiling is an
// operator knob, PT_PREFAULT_WAIT_MAX_S. Lowering it is safe (the CP deadline only
// gets more generous relative to it). RAISING it above PREFAULT_HOST_CEILING_S
// re-opens exactly the bug described above, because the CP has no way to learn the
// new value. If that knob is ever raised in production, this constant has to move
// with it.
//
// ── start: a deadline that is a function of the sandbox's DISK ───────────────
//
// COUPLED FILES: hosts/host-agent/cmd/host-agent/snapupload_stage.go
// (stageSnapUnderFence) and pause.go (awaitSnapStaging, loadAndResume).
//
// WHY A START HAS A DISK TERM AT ALL. A stop hands its upload an immutable reflink
// clone of the rootfs + stop-snap, and that clone must be taken before the guest
// runs again or the published manifest pairs a post-restart disk with pause-time
// RAM — silent until a cross-host resume days later. The clone used to be taken
// inside sandbox.stop, which cost every stop the whole of it (prod p50 1,514 ms →
// 28,959 ms at the roll that shipped it). It now runs behind the stop, under a
// per-sandbox fence the stop acquires before it returns, and the ONLY caller that
// ever waits on that fence is a /start (or a resize) on the same sandbox arriving
// before the clone lands. So the wait did not disappear — it moved from every stop
// to the rare racing start, and this is where it has to be budgeted.
//
// AND THIS SIDE IS THE DANGEROUS SIDE TO UNDER-BUDGET. A stop reaped as
// "host-agent crash?" converges to 'stopped' (see above). A START reaped that way
// does not: reconciler.ts:3064 flips 'starting' to 'failed-start', releases
// capacity AND enqueues sandbox.delete, which destroys the sandbox's disk on the
// host — while the host was in fact healthy and about to report success. That
// asymmetry is the reason this term followed the clone instead of being dropped.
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
// Sized at STAGE_CLONE_S_PER_GIB = 4 by counting exceedances over those 533:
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
// THE STAGING CLONE ITSELF HAS NOW BEEN MEASURED, and it is checked against the
// rate rather than assumed to match its proxy. Every `snap staged for upload` line
// the three prod hosts logged over the feature's whole production life
// (2026-08-12 13:39→17:19, n=55) — cp only, queue excluded:
//
//   disk_gb   n     p50 ms      max ms
//         8   1     73,097      73,097
//        10   7      3,471       9,840
//        20  34     25,372      66,878
//        40   1     27,663      27,663
//        60  12     36,027     102,277
//
// Against 4 s/GiB one sample is over: the 8 GiB box at 73,097 ms (9.1 s/GiB, and
// the ONLY 8 GiB sample). That does not move the rate, because on this side the
// budget is ADDITIVE on top of sandbox.start's flat 180 s rather than the whole
// answer — 180 + 32 = 212 s against a 73 s clone leaves 139 s for the start's own
// work, and every other measured clone clears its own budget with more room than
// that. What it does confirm is the shape: cost does not track size (the 8 GiB box
// is 15x slower per GiB than the 60 GiB one), so this stays a per-row CEILING keyed
// to the only quantity that bounds how much data a clone can be asked to map.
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
//   diskGb unknown → 580 s   2 GiB → 188 s   10 GiB → 220 s
//   20 GiB         → 260 s  50 GiB → 380 s  100 GiB → 580 s
//
// WHAT IT COSTS, since it is not free: a start that genuinely dies on the host is
// diagnosed 4 s/GiB later than before — 80 s later for the modal 20 GiB box.
// sandbox.start is not in reconcilableOps (command_recover.go), so that backstop
// does not apply. Accepted in this direction on purpose: a late diagnosis leaves a
// row in 'starting' for another minute, an early one deletes a customer's disk.
//
// WHAT THIS DOES NOT COVER, stated rather than implied: time the clone spends
// QUEUED behind cloneGate on a host stopping many sandboxes at once. The fan-out
// case is the auto-stop sweep, whose UPDATE has no LIMIT (enforceIdleStop,
// reconciler.ts). Queue depth is not a property of the row being started, so it
// cannot be priced here, and the clone takes cloneGate as BACKGROUND (cap 4 /
// bgCap 3) so a burst of stops can never hold every slot from a user's create.
// That trade is argued at the gate itself; the summary is that a starved create is
// a 20x median regression on someone who is waiting, while a queued clone is only
// ever waited on by its own sandbox's next start.
export const PREFAULT_HOST_FLOOR_S = 45;      // pause.go: the 45s floor
export const PREFAULT_HOST_S_PER_GIB = 30;    // pause.go: 30s per GiB of guest RAM
export const PREFAULT_HOST_CEILING_S = 900;   // pause.go: the cap, AND the unknown-size answer
export const STOP_WORK_SLACK_S = 120;         // margin the CP holds on top of the host's budget
export const STAGE_CLONE_S_PER_GIB = 4;       // 1 of 533 measured clones exceeds it; 5 and 6 exclude no more
export const SANDBOX_MAX_DISK_GB = 100;       // api/sandboxes.ts NON_ROOT_DISK_MAX_GB: a host-file disk is <= 100 (a root volume's leaves nothing on the host to clone)
export const STAGE_CLONE_CEILING_S = STAGE_CLONE_S_PER_GIB * SANDBOX_MAX_DISK_GB;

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

/** The staging reflink the host takes behind a stop, budgeted from the sandbox's
 *  rootfs size. Rounds the disk UP to whole GiB and clamps at the largest disk the
 *  API accepts, so a garbage disk_gb cannot mint a deadline no reconciler would
 *  ever reach — a start stuck in 'starting' for ever is the same class of bug as
 *  one reaped too early, just quieter. */
export function stageCloneBudgetS(diskGb: number | null | undefined): number {
  const disk = Number(diskGb);
  // Unknown/absent/garbage size gets the ceiling, exactly as the RAM half does:
  // guessing small here is guessing that a start which is waiting on a live clone
  // has crashed, and THAT verdict deletes the sandbox (reconciler.ts:3064).
  if (!Number.isFinite(disk) || disk <= 0) return STAGE_CLONE_CEILING_S;
  return Math.min(STAGE_CLONE_S_PER_GIB * Math.ceil(disk), STAGE_CLONE_CEILING_S);
}

/** Visibility timeout for sandbox.stop / sandbox.pause on a guest of `ramMb`.
 *  Strictly greater than hostPrefaultBudgetS(ramMb) by construction. No disk term:
 *  the stop-snap clone runs BEHIND the stop now (pause.go), so nothing inside this
 *  command is sized by the rootfs. */
export function stopVisibilityTimeoutS(ramMb: number | null | undefined): number {
  return hostPrefaultBudgetS(ramMb) + STOP_WORK_SLACK_S;
}

/**
 * The SAME deadline as stopVisibilityTimeoutS, as a SQL expression over a
 * ram_mb column — for the one-statement stop claim (sandboxStopAdmission.ts),
 * where the row's RAM is only known inside the statement that claims it.
 * Kept next to the TypeScript so the two cannot drift unnoticed;
 * sandboxStopAdmission.visibility.int.test.ts evaluates both over a sweep of
 * sizes and requires them equal.
 */
export function stopVisibilityTimeoutSql(ramMb: SQL): SQL {
  const n = (v: number) => sql.raw(String(v));
  return sql`(CASE
    WHEN (${ramMb}) IS NULL OR (${ramMb}) <= 0 THEN ${n(PREFAULT_HOST_CEILING_S + STOP_WORK_SLACK_S)}
    ELSE LEAST(CEIL(${n(PREFAULT_HOST_FLOOR_S)} + ((${ramMb})::numeric * ${n(PREFAULT_HOST_S_PER_GIB)}) / 1024), ${n(PREFAULT_HOST_CEILING_S)})::int + ${n(STOP_WORK_SLACK_S)}
  END)`;
}

/** What a boot with GPUs may take on top of any other: the host pins and zeroes
 *  all of its RAM before the guest's first instruction, and waits a second per
 *  GiB more for it (gpuReadyTimeout, host-agent gpu.go). 0 without GPUs. */
export function gpuPinS(row: { gpus?: number | null; ramMb?: number | null } | null | undefined): number {
  return Number(row?.gpus) > 0 ? Math.ceil(Number(row?.ramMb ?? 0) / 1024) : 0;
}

/** Visibility timeout for sandbox.start on a sandbox with a `diskGb` rootfs: the
 *  op table's value for the resume itself, plus the staging clone this start may
 *  have to wait out (awaitSnapStaging, pause.go) when it races its own stop.
 *  With GPUs (`box`), plus the pinning of each of the host's two boot attempts
 *  (bootWithoutVolumesIfNotReady, pause.go). */
export function startVisibilityTimeoutS(diskGb: number | null | undefined, box?: Parameters<typeof gpuPinS>[0]): number {
  return POLICIES['sandbox.start'].visibilityTimeoutS + stageCloneBudgetS(diskGb) + 2 * gpuPinS(box);
}

// ── Backup deadline (sandbox.backup) ────────────────────────────────────────
//
// THIS IS ONE HALF OF A CROSS-LANGUAGE CONTRACT. The host sizes its own S3
// upload deadline from the same model (UploadBudget, hosts/host-agent/internal/
// s3/s3.go) and this MUST stay strictly above it, staging included. Nothing
// enforces that across the language boundary but the numbers below and the test
// that pins them, so the two sets of constants are written to mirror each other
// line for line.
//
// WHAT GOES WRONG IF THEY DISAGREE, and it is not a slow backup. The reaper
// (reconciler.ts §3.1) declares a command whose visibility timeout has passed a
// dead host-agent. Raise the host's upload budget past this number and the CP
// starts reaping backups that are still uploading: the row is marked failed
// with attempts+1 and re-enqueued, the duplicate blocks on the per-sandbox
// staging lock (backup_staging_lock.go) behind the original, and three such
// reaps exhaust max_attempts and put a running customer sandbox into a
// BACKUP_FAILURE_BACKOFF_MAX_MIN pause — while every one of its uploads was
// succeeding. Prod has already bought this lesson once at the spawn deadline:
// 31 consecutive restore_clone commands reaped at 180-203 s while the host was
// finishing them at 112-512 s (see spawnVisibilityTimeoutS below).
//
// THE NUMBERS, measured 2026-09-15 over 11,549 successful prod backups in 14
// days. The largest objects on the fleet are 19.6-19.8 GiB and upload at
// 45-55 MiB/s; the slowest complete command took 892 s and p99 was 459 s. The
// 10 MiB/s rate is therefore ~5x pessimism, chosen because the failure being
// covered is a host-wide collapse rather than the steady state: during the
// 2026-09-15 18:00-18:40 churn burst on host .124 (246 sandbox.create + 245
// sandbox.stop in 35 minutes) even 2 GiB backups fell to 4.5-7.3 MiB/s.
//
// THE CAP IS LOAD-BEARING, and it is bounded by the backup interval rather than
// by politeness. A backup occupies one of the host's archiveGate slots
// (buildio.go) and one of BACKUP_INFLIGHT_PER_HOST for its whole life, so a
// deadline longer than backup_interval_min lets one sandbox's stuck upload push
// the host's other sandboxes past the staleBackups alert window
// (PT_BACKUP_STALE_MULTIPLIER x interval). At the maximum this function returns
// 3180 s (staging 600 + completion margin 180 + upload cap 2400), inside the
// 3600 s default interval.
export const BACKUP_UPLOAD_BYTES_PER_S = 10 * 1024 * 1024;
export const BACKUP_UPLOAD_BUDGET_MIN_S = 600;
export const BACKUP_UPLOAD_BUDGET_MAX_S = 2400;
/** Clone + tar + zstd, which run BEFORE the upload and are inside the command
 *  but outside the host's upload budget. Measured worst case is ~2.5 min
 *  (cloneMs 13 s on a 20 GiB-output sandbox, the rest tar+zstd); 600 s is ~4x
 *  that, and it is the term that keeps this strictly above the host's budget. */
export const BACKUP_STAGING_HEADROOM_S = 600;
/** Reserved AFTER the upload for the completion POST (4 attempts x 30 s plus
 *  backoff, main.go) and the staging cleanup. The host stops its upload this far
 *  short of the visibility timeout it was handed (offloadUploadDeadline,
 *  hosts/host-agent/cmd/host-agent/offload_deadline.go), so the command reports
 *  before the reaper can call it dead. Mirrors offloadCompletionMargin. */
export const OFFLOAD_COMPLETION_MARGIN_S = 180;
/** Slack over the raw ceiling, for the tar headers and zstd framing a stored
 *  (incompressible) block still carries. Both are far below 1%. */
const OFFLOAD_CEILING_SLACK = 1.01;

/** The host's S3 upload budget for `bytes`, mirroring UploadBudget in
 *  hosts/host-agent/internal/s3/s3.go. Exported for the test that pins the two
 *  together; callers want backupVisibilityTimeoutS. */
export function backupUploadBudgetS(bytes: number): number {
  const estS = Math.ceil(bytes / BACKUP_UPLOAD_BYTES_PER_S);
  return Math.min(BACKUP_UPLOAD_BUDGET_MAX_S, Math.max(BACKUP_UPLOAD_BUDGET_MIN_S, estS));
}

/** Visibility timeout for an op that ENDS IN AN S3 UPLOAD of a whole rootfs —
 *  sandbox.backup and sandbox.archive, the only two callers of the host's
 *  s3.Client.Upload — on a sandbox whose last such object weighed
 *  `uploadSizeBytes` on a `diskGb` rootfs (plus `ramMb` of memory image, which
 *  an archive of a stopped sandbox carries). Strictly greater than the host's
 *  upload budget plus staging and the completion margin, and never below the
 *  op table's flat value so this can only ever widen the window an upload had.
 *
 *  SIZED FROM THE LARGER OF THE LAST OBJECT AND THE ROOTFS CEILING. The host
 *  sizes its upload budget from the object it is ABOUT to send, which does not
 *  exist when this command is enqueued. The last object alone under-sizes a
 *  sandbox that grew: a 9 GiB backup that grows to 20 GiB was handed 1800 s
 *  here while the host allowed its upload alone 2048 s, so the reaper would call
 *  a healthy upload dead. The tarball is a compressed copy of the rootfs, so
 *  the rootfs size (with framing slack) bounds it; the measured size still wins
 *  when it is larger (an archive also carries a memory image and any
 *  quarantined candidates). Over-estimating costs crash-detection latency,
 *  bounded by the cap below; under-estimating costs a re-clone and re-upload.
 *
 *  THE HOST ENFORCES THE OTHER HALF. Staging is not bounded by any size model,
 *  so the host also refuses to let its upload run past this deadline less
 *  OFFLOAD_COMPLETION_MARGIN_S, measured from when it received the command.
 *  Together: the upload can never outlive this deadline, whatever staging took. */
export function s3OffloadVisibilityTimeoutS(
  uploadSizeBytes: number | null | undefined,
  diskGb: number | null | undefined,
  ramMb?: number | null | undefined,
): number {
  const measured = Number(uploadSizeBytes);
  const disk = Number(diskGb);
  const ram = Number(ramMb);
  const ceiling = (Number.isFinite(disk) && disk > 0 ? disk * 1024 * 1024 * 1024 : 0)
    + (Number.isFinite(ram) && ram > 0 ? ram * 1024 * 1024 : 0);
  const bytes = Math.max(
    Number.isFinite(measured) && measured > 0 ? measured : 0,
    ceiling > 0 ? Math.ceil(ceiling * OFFLOAD_CEILING_SLACK) : 0,
  );
  if (bytes <= 0) return POLICIES['sandbox.backup'].visibilityTimeoutS;
  return Math.max(
    POLICIES['sandbox.backup'].visibilityTimeoutS,
    BACKUP_STAGING_HEADROOM_S + OFFLOAD_COMPLETION_MARGIN_S + backupUploadBudgetS(bytes),
  );
}

/** The ops whose host-side handler finishes with a whole-rootfs S3 upload, and
 *  which therefore get the size-derived deadline instead of the flat table
 *  value. Both reach s3.Client.Upload (main.go), so both are bounded by the
 *  same UploadBudget and both are reaped by the same rule.
 *
 *  sandbox.archive is here for a reason that is easy to miss: it has its own
 *  four enqueue sites and none of them were the one that failed, but it shares
 *  the upload budget with backup. Raising that budget for backups alone would
 *  have quietly narrowed archive's margin — a 15.4 GiB archive (the largest
 *  measured over 30 days of prod) goes from a 900 s upload allowance under a
 *  1800 s deadline to a 1577 s one, which staging can push past the reaper. */
export const S3_OFFLOAD_OPS = new Set(['sandbox.backup', 'sandbox.archive']);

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
// measurement, and hostCommandPolicy's own STAGE_CLONE_S_PER_GIB derivation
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

/** A merge's apply rate, from the dev rig's 2026-10-28 failures: each attempt
 *  copied up 2 GiB (2048 blocks) in ~105 s of apply after ~55 s of loading the
 *  side's index, ~20 blocks/s. 10 is half that: spilled blocks are PUT and the
 *  hot ones read back. The path term covers a side of many tiny files, whose
 *  cost is in the index walk and the plan rather than in blocks. */
export const MERGE_BLOCKS_PER_S = 10;
export const MERGE_PATHS_PER_S = 2000;
/** Loading head and side indexes, publish and the completion POST. */
export const MERGE_STARTUP_HEADROOM_S = 300;
/** A merge holds its volume's FIFO (and every writer behind it) while it runs. */
export const MERGE_VISIBILITY_MAX_S = 4 * 3600;

/** Visibility timeout for a volume.gateway.merge batch: its side commits'
 *  dirty_blocks and changed_paths (for a resubmission, those of the commits it
 *  carries), never below the table's floor. Reaped at the flat 600 s, a large
 *  side was failed while the gateway was still applying it, its late hand-off
 *  refused, and every retry started over. The host cancels the run at the same
 *  deadline (cmdExecDeadline), so a reaped merge does not keep the volume.
 *
 *  The estimate knows only the sides: a few small files merged onto a head of
 *  millions can still run past it, and a deadline failure is never charged to
 *  a job, so the same 600 s came back on every retry and the FIFO never moved.
 *  Each retryable failure of the batch's jobs doubles the deadline instead.
 *
 *  Both still guessed too low for a healthy merge onto a large head: it was
 *  killed mid-apply, started over, and the volume's next job began at 600 s
 *  again. A merge now asks for more while it makes progress (hostExtendMerge),
 *  so this is how long one may run without any, up to MERGE_VISIBILITY_MAX_S. */
export function mergeVisibilityTimeoutS(dirtyBlocks: number, changedPaths: number, failures = 0): number {
  const b = Number.isFinite(dirtyBlocks) && dirtyBlocks > 0 ? dirtyBlocks : 0;
  const p = Number.isFinite(changedPaths) && changedPaths > 0 ? changedPaths : 0;
  const f = Number.isFinite(failures) && failures > 0 ? Math.min(Math.floor(failures), 8) : 0;
  const est = MERGE_STARTUP_HEADROOM_S + Math.ceil(b / MERGE_BLOCKS_PER_S) + Math.ceil(p / MERGE_PATHS_PER_S);
  return Math.min(MERGE_VISIBILITY_MAX_S, Math.max(POLICIES['volume.gateway.merge'].visibilityTimeoutS, est) * 2 ** f);
}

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

/** Ops whose host-side handler can block on the stop-snapshot staging fence, and
 *  which therefore get the DISK-derived deadline instead of the flat table value.
 *
 *  sandbox.start is the one that needs it: loadAndResume's first statement is
 *  awaitSnapStaging, and 180 s flat is not a lot of room next to a clone prod has
 *  measured at 102 s. sandbox.resize_boot fences too and is deliberately NOT here —
 *  it has no POLICIES entry, so it already gets the 1800 s table default, which is
 *  ~5x any measured clone. Adding it here would SHORTEN its deadline. */
export const STAGE_FENCED_OPS = new Set(['sandbox.start']);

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
  'sandbox.push_snap':            'no-tap',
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
  'sandbox.egress_blocked':       'no-tap',   // reads the denial buffer; changes nothing
  'sandbox.kortix_relay_binding': 'no-tap',   // reads an existing host-owned listener; never activates
  'sandbox.exec':                 'no-tap',
  'sandbox.run-code':             'no-tap',
  'sandbox.files.read':           'no-tap',
  'sandbox.files.write':          'no-tap',
  'sandbox.files.list':           'no-tap',
  'sandbox.files.delete':         'no-tap',
  'sandbox.files.mkdir':          'no-tap',
  'sandbox.expose':               'no-tap',
  'sandbox.unexpose':             'no-tap',
  'sandbox.ssh-keys':             'no-tap',
  'sandbox.grow_disk':            'no-tap',
  'sandbox.resize_live':          'no-tap',   // resizes the live VM; its TAP is untouched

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
  // Volumes: device and data work against an existing TAP, or none at all.
  'volume.mount':                 'no-tap',
  'volume.unmount':               'no-tap',
  'volume.commit':                'no-tap',
  'volume.pull':                  'no-tap',
  'volume.sync':                  'no-tap',
  'volume.logapply':              'no-tap',
  'volume.gateway.merge':         'no-tap',
  'volume.gateway.subimage':      'no-tap',
  'volume.gateway.mkempty':       'no-tap',
  'volume.gateway.convert':       'no-tap',
  'volume.gateway.redact':        'no-tap',
  'volume.gateway.mkrootfs':      'no-tap',
  'volume.flush_l2':              'no-tap',
  'volume.share.attach':          'no-tap',
  'volume.share.detach':          'no-tap',
  'volume.prewarm':               'no-tap',
  'volume.index':                 'no-tap',
  'volume.rpo':                   'no-tap',
  'volume.format':                'no-tap',
  'volume.status':                'no-tap',
  'volume.discard':               'no-tap',
};

// ── volume mounts ─────────────────────────────────────────────────────────
/** Ops that boot a guest and therefore carry `volMounts` (Volumes v1, see vol/mounts.ts).
 *  sandbox.restore cold-boots the snapshot's rootfs, which holds no volume:
 *  left out, the guest came back with empty directories at its mount paths
 *  while every mount still read `mounted`. */
export const VOL_BOOT_OPS = new Set(['sandbox.create', 'sandbox.start', 'sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.resize_boot', 'sandbox.clone']);

/** Every op that brings a sandbox's VM up, the host agent's vmLifecycleOps
 *  (recovery_pending.go): each carries the org's own disk limits and NIC cap when
 *  it has them (withVmLimits), so every disk and NIC of every boot and restore gets them. */
export const DISK_LIMIT_OPS = new Set(['sandbox.create', 'sandbox.start', 'sandbox.resume', 'sandbox.restore', 'sandbox.restore_from_backup', 'sandbox.restore_clone', 'sandbox.resize_boot', 'sandbox.clone']);
/** Boot ops that carry a scratch disk (scratchDisk.ts). A root-volume sandbox boots only by
 *  sandbox.create (a start is a cold boot, sandbox.start is never used for it). */
export const SCRATCH_BOOT_OPS = new Set(['sandbox.create']);
/** Boot ops whose completion carries the boot's mounted reports (vol/hostApi.ts carriedMountReports). */
export const VOL_CARRY_REPORT_OPS = new Set(['sandbox.create', 'sandbox.start']);
/** Ops whose host-side run includes a final volume commit: more visibility when a read/write mount exists. */
export const VOL_FLUSH_OPS = new Set(['sandbox.stop', 'sandbox.pause', 'sandbox.start', 'sandbox.restore', 'sandbox.delete']);
export const VOL_FLUSH_EXTRA_S = 120;
// Loaded on first use: most enqueues never need it, and keeping the volume
// modules out of this file's import graph keeps every importer's graph small.
const volMountsForCommand = async (...a: Parameters<typeof import('./vol/mounts').volMountsForCommand>) =>
  (await import('./vol/mounts')).volMountsForCommand(...a);

/** True when `op` hands the sandbox a TAP with no nft chain on it. Unknown ops
 *  answer true — see the fail-closed note on OP_TAP_CLASS. */
export function isFreshTapOp(op: string): boolean {
  return (OP_TAP_CLASS[op] ?? 'fresh-tap') === 'fresh-tap';
}

import { ulid } from 'ulid';
import { noteBootCommand } from './bootOrgHint';
import { getTableColumns, sql, type SQL } from 'drizzle-orm';
import { db } from './db/client';
import type { CapacityReservation } from './scheduler';
import type { ResidentReady } from './sandboxStartClaim';
import { inOrder, type PipelinedTx } from './db/pipeline';
import { hostCommands, sandboxes, hosts } from './db/schema';
import { VOL_V_CHUNK_BEHIND } from './vol/meta';
import { wakeHost } from './commandWake';
import { egressPayload } from './api/network';
import { SECRETS_WIRE_VERSION } from './orgSecrets/lease';
import type { DestroyReason } from './destruction';
import { anyOrgVmLimits, orgDiskLimits, orgNetMbps, cfgBool, guestSrsoMicrocodeEnabled, K } from './config';

/**
 * The sandbox.backup commands that are IN FLIGHT right now, as (sandbox_id,
 * host_id). "In flight" means an unfinished command still inside its OWN
 * visibility window — nothing else counts, and in particular NOT
 * sandboxes.backup_state.
 *
 * WHY THIS EXISTS, measured on prod 2026-08-13. backup_state is set to 'pending'
 * when the CP claims a backup (reconciler.claimDueBackups, POST /:id/backup) and
 * cleared ONLY by the host's completion callback (POST /commands/complete,
 * api/hosts.ts). Every other way a backup can end leaves it set: the visibility
 * reaper marks the COMMAND failed and never touches the sandbox row, a host roll
 * restarts the agent and drops its in-flight work, a CP restart loses the
 * callback mid-request. Both claim sites then excluded 'pending' for ever, so
 * ONE lost completion removed a running customer sandbox from backup
 * PERMANENTLY — and the 7-day host_commands purge then erased the evidence that
 * a backup had ever been attempted. Measured on prod:
 *
 *   12 running, non-deleted customer sandboxes sat at backup_state='pending'
 *   with no live sandbox.backup command. The worst had gone 4.81 DAYS without a
 *   backup. 17 of the 90 running rows read 'pending' at that moment.
 *
 * That is not a cosmetic wedge. The reconciler's destructive paths are
 * survivable only where a completed backup exists, so a sandbox wedged out of
 * backup is a deletion that cannot be walked back.
 *
 * The fix is deliberately NOT another place that clears backup_state. A state
 * that stays wrong until someone remembers to clear it IS the defect, and the
 * next clearer can be forgotten just as easily as this one was. Instead the
 * claim reads the fact directly, and the fact EXPIRES BY ITSELF: past
 * visibility_timeout_s a command stops counting whatever happened to it, so no
 * lost callback, no crashed reaper and no path added years from now can wedge a
 * sandbox out of backups. Self-healing by construction, not by remembering.
 *
 * Deliberately NOT `status IN ('pending','in_progress')`: a command nothing ever
 * picks up stays status='pending' with no clock on it at all, which is the same
 * permanent-exclusion bug moved one table over. finished_at plus the window is
 * the only formulation with no wedge left in it.
 *
 * The clock is COALESCE(picked_at, created_at) — character for character the one
 * the visibility reaper uses (reconciler.ts §3.1), so "live" means exactly "the
 * reaper has not reaped it yet" and the two cannot drift into disagreeing about
 * the same command. It matters: sandbox.backup has max_attempts=3, and a
 * re-enqueued command legitimately runs past its FIRST window. Measured over 7
 * days of prod (10,415 completed backups), the fraction that outlived the window
 * and would have been claimed a second time — a wasted full tar+upload of a
 * whole rootfs:
 *
 *   from created_at                  42 / 10,415  (0.40 %, ~6 duplicates/day)
 *   from COALESCE(picked_at, …)       8 / 10,415  (0.077 %)
 *
 * Still bounded, so still wedge-free: picked_at only advances when a host picks
 * the command up (it IS working on it), the reaper NULLs it on every re-enqueue
 * so the fallback is the fixed created_at, and at max_attempts the command is
 * marked failed with finished_at set. Nothing here can be refreshed for ever.
 *
 * backup_state is still written — the dashboard and /v1/sandboxes render it —
 * it just no longer GATES anything.
 *
 * ONE definition, THREE questions. Both claim sites ask "is THIS sandbox's
 * backup in flight" (matched on sandbox_id), and claimDueBackups also asks "how
 * many are in flight on THIS host" for the BACKUP_INFLIGHT_PER_HOST cap (#627,
 * grouped by host_id). They are the same rows read two ways on purpose: two
 * hand-written copies of this window would eventually disagree about whether one
 * command is live, and every way they can disagree ends in something that never
 * expires — a sandbox, or a whole host, wedged out of backups for good. host_id
 * is selected here rather than re-derived by the caller for the same reason.
 *
 * Callers must use NOT EXISTS, never `id NOT IN (…)`: sandbox_id is nullable, and
 * a single NULL makes NOT IN answer NULL for every row — the claim would match
 * nothing at all, which is the wedge again, fleet-wide. NOT EXISTS simply never
 * matches a NULL, so the rows stay countable for the per-host cap (a backup
 * command occupies the host's archiveGate slot whether or not we can attribute
 * it to a sandbox row) while being harmless to the per-sandbox test.
 */
export const LIVE_BACKUP_CMDS = sql`
  SELECT sandbox_id, host_id
    FROM ${hostCommands}
   WHERE op = 'sandbox.backup'
     AND finished_at IS NULL
     AND COALESCE(picked_at, created_at) > NOW() - make_interval(secs => visibility_timeout_s)`;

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
  // Required — by the compiler, see enqueueHostCommand — when op is
  // 'sandbox.delete'. Never read at runtime; it exists to force the author of a
  // destructive call to name a justification from apps/api/src/destruction.ts.
  destroys?: DestroyReason;
  // What withEgressReplay would read back, when the caller already holds it:
  // the create path inserted this sandbox's row, its secret bindings and its
  // mount rows in the same transaction and has the host row in hand. Skips one
  // sequential read on every create, inside the spawn transaction (which the
  // status page's create time includes, host_commands.created_at being its
  // start).
  createBootSnapshot?: import('./vol/mounts').CreateBootSnapshot;
  terminalMountPlan?: import('./vol/terminalCreateMounts').TerminalCreateMountPlan;
  replayKnown?: { metadata: unknown; hasLiveSecrets: boolean; hasVolMounts: boolean; secretPolicyV: number | null; orgId?: string | null };
  // Told how long each read and the INSERT took (ms), so the create path can
  // break its enqueue down in [create-timing] (createPhaseClock charge()):
  // enq_replay, enq_vol, enq_scratch, enq_insert. Prod 2026-11-04: a create
  // with drive mounts spent p50 241 ms in its enqueue with nothing to say where.
  phase?: (name: string, ms: number) => void;
  // The owner of a template capture's builder (seedBaker.ts): its template's org (null for a platform
  // template) and whether the template is a browser's. withGuestSrso decides from it; a builder without it
  // gets no guestSrso. `ask`, when set, is the owner's answer the caller already took (seedBaker.ts decides
  // once, before it reads the lineage); unset, withGuestSrso asks for orgId.
  guestSrsoOwner?: { orgId: string | null; browser: boolean; ask?: boolean };
}

/**
 * op:'sandbox.delete' destroys the sandbox's on-disk rootfs and snapshots. It is
 * the command that lost sbx_01KZP370WDB8DGYNAQM1B875VR and its completed 4.87 GB
 * backup on 2026-08-12 — enqueued unconditionally, with no reference to
 * backup_s3_key or backup_state, eleven days after the identical 08-01 loss was
 * "fixed" inside one unrelated function.
 *
 * So the type system asks the question the eleventh call site will not think to:
 * a 'sandbox.delete' enqueue does not COMPILE unless it names a DestroyReason,
 * and every DestroyReason is an entry in DESTROY_SITES stating in one line why
 * that site is allowed to destroy data (or that it is UNSAFE and tracked).
 *
 * A compiler error beats the source guard for this half because it fires while
 * the line is being written rather than in CI, and because it cannot be silenced
 * by moving code between files. The source guard still covers it — raw-SQL
 * deleted_at writes have no call signature to hang a type off, and `as any` can
 * still route around this one.
 */
type RequireDestroyProof<O extends string> =
  O extends 'sandbox.delete' ? { destroys: DestroyReason } : { destroys?: never };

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
async function withEgressReplay(dbOrTx: any, args: EnqueueArgs, lateReplay?: { row: EnqueueArgs['replayKnown'] }): Promise<{ payload: unknown; volMounts?: boolean; orgId?: string; metadata?: unknown; rowRead?: boolean }> {
  const payload = args.payload;
  if (!args.sandboxId) return { payload };                              // host-scoped op
  if (!isFreshTapOp(args.op)) return { payload };
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return { payload };
  // "Has volume mounts" rides on the same row read (an index probe), so a
  // boot op learns whether to build volMounts without a query of its own. A
  // caller that holds the answers (args.replayKnown) skips the read.
  const rows = lateReplay ? (lateReplay.row ? [lateReplay.row] : []) : args.replayKnown ? [args.replayKnown] : await dbOrTx.execute(sql`
    SELECT s.metadata, s.org_id AS "orgId",
           h.secret_policy_v AS "secretPolicyV",
           EXISTS (
             SELECT 1 FROM sandbox_secret_bindings b
              WHERE b.sandbox_id = s.id AND b.revoked_at IS NULL
           ) AS "hasLiveSecrets",
           EXISTS (
             SELECT 1 FROM volume_mounts m
              WHERE m.sandbox_id = s.id AND m.unmounted_at IS NULL
           ) AS "hasVolMounts"
      FROM sandboxes s
      LEFT JOIN hosts h ON h.id = ${args.hostId}
     WHERE s.id = ${args.sandboxId}
     LIMIT 1
  `);
  const target = (rows as any[])[0];
  const volMounts = target?.hasVolMounts === true;
  // The sandbox's org rides on the same row (withVmLimits); undefined from a hint that has none.
  const orgId = typeof target?.orgId === 'string' && target.orgId ? target.orgId as string : undefined;
  if (target?.hasLiveSecrets && Number(target.secretPolicyV ?? 0) < SECRETS_WIRE_VERSION) {
    throw new Error(
      `refusing ${args.op} for ${args.sandboxId} on host ${args.hostId}: `
      + `live org-secret bindings require secret_policy_v >= ${SECRETS_WIRE_VERSION}`,
    );
  }
  // The row's metadata rides along too (withGuestSrso: a browser's sandbox, a template builder).
  const rowRead = !!target;
  if ((payload as Record<string, unknown>).egress != null) return { payload, volMounts, orgId, metadata: target?.metadata, rowRead }; // caller was explicit
  const meta = target?.metadata;
  const eg = await egressPayload(args.sandboxId, { metadata: meta }, dbOrTx, { noLiveBindings: !target?.hasLiveSecrets });
  return { payload: Object.keys(eg).length ? { ...(payload as Record<string, unknown>), ...eg } : payload, volMounts, orgId, metadata: meta, rowRead };
}

/**
 * Per-row visibility timeout for the two op families whose host-side handler can
 * block on something sized by the sandbox: the prefault-gated ops (stop/pause,
 * sized by ram_mb) and the staging-fenced ops (start, sized by disk_gb).
 *
 * Centralised here for the same reason the egress replay is: sandbox.stop is
 * enqueued from ~10 places — POST /:id/stop, POST /:id/pause, migrateSandbox's
 * source-side stop, the admin host-drain, the auto-stop reaper, the suspension
 * cleanup, and four reconciler convergence paths — and a fix that each of them
 * had to remember is a fix that the eleventh call site silently won't have.
 *
 * The read is a primary-key lookup on the sandbox we are already queueing a
 * command for, and it happens only for these ops, so no hot path (exec, files,
 * run-code) grows a query. ONE read serves both families: they need different
 * columns of the same row, and branching after the query costs nothing while
 * branching before it would cost a second round trip on some future op that
 * needs both.
 *
 * Failure DEGRADES, it does not propagate — the opposite of withEgressReplay,
 * deliberately. There, not knowing the policy means booting a sandbox open, so
 * refusing to enqueue is the safe answer. Here, not knowing the size costs only
 * crash-detection latency, while refusing to enqueue would fail a user's stop (or
 * strand a reaper's) on a transient DB blip. So an unreadable row falls back to
 * the unknown-size deadline, which is the most generous one — never a short one
 * that could reap a live host.
 */
async function sizeAwareVisibilityS(dbOrTx: any, sandboxId: string, op: string): Promise<{ s: number; row?: any }> {
  const forStart = STAGE_FENCED_OPS.has(op);
  const forOffload = S3_OFFLOAD_OPS.has(op);
  try {
    const rows = await dbOrTx.execute(sql`
      SELECT ram_mb AS "ramMb", burst_ram_mb AS "burstRamMb", disk_gb AS "diskGb", cpu, gpus, vsock_cid AS "vsockCid",
             backup_size_bytes AS "backupSizeBytes", archived_size_bytes AS "archivedSizeBytes",
             EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = sandboxes.id
                       AND m.unmounted_at IS NULL AND NOT m.read_only) AS "volRw"
        FROM sandboxes WHERE id = ${sandboxId} LIMIT 1
    `);
    const row = (rows as any[])[0];
    // Every use below is of the guest's memory (its stop image, its archive, a start's recovered shape): a burst
    // RAM sandbox's is its burst_ram_mb (scheduler.ts guestRamMb).
    if (row && Number(row.burstRamMb) > Number(row.ramMb)) row.ramMb = Number(row.burstRamMb);
    if (forOffload) {
      // Each op is sized by the object IT writes: a backup by the last backup
      // tarball, an archive by the last archive. They compress differently and
      // a sandbox can have one without the other.
      // An archive of a stopped sandbox also carries its memory image, so its
      // ceiling includes ram_mb; a live backup tars the rootfs alone.
      const measured = op === 'sandbox.archive' ? row?.archivedSizeBytes : row?.backupSizeBytes;
      return { s: s3OffloadVisibilityTimeoutS(measured == null ? null : Number(measured), row?.diskGb,
        op === 'sandbox.archive' ? row?.ramMb : null) };
    }
    return forStart ? { s: startVisibilityTimeoutS(row?.diskGb, row), row } : { s: stopVisibilityTimeoutS(row?.ramMb), row };
  } catch (e: any) {
    // Say so. A degrade that is silent is a degrade nobody fixes: if this query
    // ever breaks outright (renamed column, permissions) every stop would quietly
    // take the 1020 s deadline and crash detection on stop would be dead without
    // a single symptom.
    console.warn(`[enqueue] ram_mb/disk_gb lookup failed for ${sandboxId}, using the unknown-size ${op} deadline: ${e?.message ?? e}`);
    // Unknown size → the ceiling-based deadline on whichever side we are on.
    if (forOffload) return { s: s3OffloadVisibilityTimeoutS(null, null) };
    return { s: forStart ? startVisibilityTimeoutS(null) : stopVisibilityTimeoutS(null) };
  }
}

/**
 * Splice the sandbox's shape (cpu, ramMb, gpus, vsockCid) into a sandbox.start payload.
 *
 * The host needs it when a jail has a kept rootfs but no stop-meta — a stop
 * whose hypervisor wedged, taken by an agent from before the disk-only fix. The
 * VM entry that held the shape is gone, so without it the start hard-fails on
 * "read stop-meta" and the sandbox can only come back from a backup. Six call
 * sites enqueue sandbox.start; done here so none can forget it.
 *
 * The row is the one sizeAwareVisibilityS already read for the start deadline,
 * so this costs no query. No row (explicit deadline, or a failed read) sends the
 * payload unchanged, which is the pre-fix behaviour. Caller values win.
 */
function withStartShape(payload: unknown, row: any): unknown {
  if (!row || payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const shape: Record<string, number> = {};
  if (Number(row.cpu) > 0) shape.cpu = Number(row.cpu);
  if (Number(row.ramMb) > 0) shape.ramMb = Number(row.ramMb);
  if (Number(row.gpus) > 0) shape.gpus = Number(row.gpus);
  if (Number(row.vsockCid) > 0) shape.vsockCid = Number(row.vsockCid);
  return { ...shape, ...(payload as Record<string, unknown>) };
}

type EnqueueIn<O extends string> = Omit<EnqueueArgs, 'op' | 'destroys'> & { op: O } & RequireDestroyProof<O>;

export async function enqueueHostCommand<O extends string>(
  argsIn: EnqueueIn<O>,
  tx?: any,
  dispatchingSpawnCommit?: () => void,
): Promise<string> {
  // Collapsed plain spawns have already dispatched their row writes in wire
  // order. Their final enqueue uses the same terminal batch as mounted spawns,
  // while keeping this entry point (and its retry/failure hooks) unchanged.
  if (dispatchingSpawnCommit) {
    if (!tx?.send || (argsIn.op !== 'sandbox.create' && argsIn.op !== 'sandbox.restore_clone')) {
      throw new Error('committing enqueue requires a pipelined spawn transaction');
    }
    return enqueueSpawnAndCommit(argsIn as EnqueueIn<'sandbox.create' | 'sandbox.restore_clone'>, tx, dispatchingSpawnCommit);
  }
  const args = argsIn as EnqueueArgs;
  return insertCommand(args, await commandRow(args, tx), tx);
}

/**
 * The INSERT enqueueHostCommand would run, unsent, for a transaction that
 * sends it in its own batch (db/pipeline.ts). The row is built exactly as
 * enqueueHostCommand builds it, reads and all (a no-TAP volume op takes
 * none). Like any transactional enqueue, the caller wakes the host after
 * COMMIT. Not for cas.gc: its unique-index arbitration needs answers between
 * statements (insertCommand).
 */
export async function hostCommandInsert<O extends string>(argsIn: EnqueueIn<O>, tx: any): Promise<{ id: string; insert: PromiseLike<unknown> }> {
  const args = argsIn as EnqueueArgs;
  if (args.op === 'cas.gc') throw new Error('cas.gc is enqueued with enqueueHostCommand');
  const command = await commandRow(args, tx);
  return { id: command.id, insert: tx.insert(hostCommands).values(command) };
}

/**
 * User DELETE admission whose unchanged tombstone is already built. The host
 * comes from the sandbox AFTER that statement executes, not from a cached row
 * or from a reply we must wait for. These remain TWO statements: the command's
 * live-RW allowance must retain its ordinary post-tombstone snapshot.
 *
 * This is the terminal batch of a top-level pipelined transaction. No query or
 * fallible work may follow it in the callback; the caller wakes only after the
 * returned pre-transition facts and the command have committed together.
 */
export async function enqueueDeleteWithTombstone(
  args: Omit<EnqueueIn<'sandbox.delete'>, 'hostId' | 'phase'> & { sandboxId: string; admission?: SQL; billingFacts?: boolean; terminalCapture?: SQL },
  tx: PipelinedTx,
  tombstone: SQL,
): Promise<any[]> {
  const baseline = policyFor(args.op).visibilityTimeoutS;
  // Delete is a no-TAP op: commandRow does no replay or scratch work. An
  // explicit timeout suppresses its mount probe; the INSERT takes that snapshot
  // itself. The placeholder host never reaches the row sent to Postgres.
  const command = await commandRow({ ...args, hostId: '', visibilityTimeoutS: args.visibilityTimeoutS ?? baseline }, tx);
  const visibility = args.visibilityTimeoutS === undefined
    ? sql`${baseline} + CASE WHEN EXISTS (
        SELECT 1 FROM volume_mounts
         WHERE sandbox_id = ${args.sandboxId} AND unmounted_at IS NULL
           AND read_only IS NOT TRUE
      ) THEN ${VOL_FLUSH_EXTRA_S} ELSE 0 END`
    : sql`${command.visibilityTimeoutS}`;
  // Optional late handler admission sets a transaction-local ID fence. Both
  // the caller's revoke/tombstone and this INSERT must check it. On refusal
  // nothing is written; the handler receives the original admission response.
  // capacityFreed: the tombstone found a sandbox whose room was already given back (its SET, api/sandboxes.ts),
  // so this command's completion does not give it back again (api/hosts.ts).
  const payload = args.admission
    ? sql`jsonb_build_object('sandboxId', s.id, 'vsockCid', s.vsock_cid)
        || CASE WHEN current_setting('pt.delete_capacity_freed', true) = s.id THEN jsonb_build_object('capacityFreed', true) ELSE '{}'::jsonb END`
    : sql`${JSON.stringify(command.payload)}::jsonb`;
  const fence = args.admission
    ? sql`AND current_setting('pt.delete_admitted', true) = ${args.sandboxId}` : sql``;
  const results = await tx.send([...(args.admission ? [args.admission] : []), tombstone, sql`
    INSERT INTO ${hostCommands} (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
    SELECT ${command.id}, s.host_id, s.id, ${command.op}, ${payload},
           ${command.status}, ${visibility}, ${command.maxAttempts}
      FROM ${sandboxes} s WHERE s.id = ${args.sandboxId} AND s.host_id IS NOT NULL ${fence}
  `, ...(args.billingFacts ? [sql`
    SELECT 1 AS ok, billable_since, gpus, gpu_model,
      EXISTS (SELECT 1 FROM volume_mounts m WHERE m.sandbox_id = s.id AND m.mount_path = '/') AS root_volume
      FROM sandboxes s WHERE s.id = ${args.sandboxId}
        AND current_setting('pt.delete_admitted', true) = ${args.sandboxId}
  `] : []), ...(args.terminalCapture ? [args.terminalCapture] : [])], { commit: true });
  if (!args.admission) return results[0];
  return [{ ...results[1][0], ...results[0][0], ...(args.billingFacts ? { billing_alive: results[3] } : {}) }];
}

/**
 * Terminal boot enqueue for a spawn whose other writes have finished. The
 * normal policy/mount/scratch reads still run before the committing batch.
 * `dispatchingCommit` fences connection-drop retries before COMMIT can reach
 * the server: losing its answer must not create a second sandbox on retry.
 * No wake here; the route signals only after the transaction resolves.
 */
export async function enqueueSpawnAndCommit(
  args: EnqueueIn<'sandbox.create' | 'sandbox.restore_clone'>,
  tx: PipelinedTx,
  dispatchingCommit: () => void,
): Promise<string> {
  const plan = args.terminalMountPlan;
  if (plan && (args.op !== 'sandbox.create' || plan.sandboxId !== args.sandboxId || !args.replayKnown
    || args.replayKnown.hasLiveSecrets || args.createBootSnapshot)) throw new Error('invalid terminal mount command');
  // The plan has no scratch and no secret replay. Its SQL validator is already
  // queued on this checkout; capability and concrete host are selected below.
  const command = await commandRow(plan ? { ...args, replayKnown: { ...args.replayKnown!, hasVolMounts: false } } : args as EnqueueArgs, tx);
  const insert = plan ? sql`
    INSERT INTO ${hostCommands} (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
    SELECT ${command.id}, s.host_id, s.id, ${command.op},
      ${JSON.stringify(command.payload)}::jsonb || jsonb_build_object('volMounts',
        ${JSON.stringify(plan.variants)}::jsonb -> least(h.vol_v, ${VOL_V_CHUNK_BEHIND})::text, 'volReportsInDone', true),
      ${command.status}, ${command.visibilityTimeoutS}, ${command.maxAttempts}
    FROM ${sandboxes} s JOIN ${hosts} h ON h.id = s.host_id
    WHERE s.id = ${args.sandboxId} AND current_setting('pt.mount_plan', true) = s.id
    RETURNING id
  ` : tx.insert(hostCommands).values(command);
  const t = performance.now();
  dispatchingCommit();
  const results = await tx.send([insert], { commit: true });
  if (plan && results[0].length !== 1) throw new Error('terminal mount command not inserted');
  // The create clock's insert phase now includes the overlapped COMMIT.
  // The only caller supplies a synchronous in-memory timing accumulator.
  args.phase?.('enq_insert', performance.now() - t);
  return command.id;
}

/**
 * The sandbox.clone command's INSERT for a clone or fork whose insert transaction
 * sends its writes and COMMIT as one batch (api/sandboxes.ts copyInsertPipelined,
 * org setting spawnFewerRoundTrips). The same row enqueueHostCommand would insert
 * in that transaction, built without its egress-replay read: the caller states
 * the answers (replayKnown) for the row it inserts in the same batch, a new
 * sandbox that cannot have secret bindings or volume mounts yet, and the read
 * would only have returned that row. The caller sends the statement, and wakes
 * the host after COMMIT as every transactional enqueue does.
 */
export async function cloneCommandInsert(argsIn: EnqueueIn<'sandbox.clone'>, tx: any) {
  const args = argsIn as EnqueueArgs;
  if (args.op !== 'sandbox.clone' || !args.replayKnown || args.replayKnown.hasLiveSecrets || args.replayKnown.hasVolMounts
    || !tx) throw new Error('invalid pipelined clone command');
  const command = await commandRow(args, tx);
  // Wrapped: a builder is a thenable, and an async function returning one would
  // run it here instead of handing it to the caller's batch.
  return { insert: tx.insert(hostCommands).values(command) };
}

/**
 * enqueueHostCommand in two halves, for a caller with a write of its own to make
 * first: the reads that build the row (the egress replay, the size read, the
 * mounts) go out NOW, beside that write, and the INSERT waits for insert().
 * /start reads beside its claim re-check this way, instead of after it: one
 * sequential database round trip fewer per start (scripts/cp-roundtrips.sh).
 *
 * Never transactional. A read failure surfaces from insert(), exactly as from
 * enqueueHostCommand; a caller that returns without inserting leaves nothing
 * written and no rejection unhandled.
 */
export function prepareHostCommand<O extends string>(argsIn: EnqueueIn<O>, opts: { readOnlyStart?: boolean; mountedStart?: boolean; speculativeHeldStart?: boolean; residentReady?: ResidentReady; heldReady?: ResidentReady } = {}) {
  const args = argsIn as EnqueueArgs;
  const snapshot = opts.residentReady ?? opts.heldReady;
  const atomicHeld = opts.heldReady;
  if (atomicHeld && (opts.residentReady || !opts.readOnlyStart || args.visibilityTimeoutS !== undefined
      || !args.payload || typeof args.payload !== 'object' || 'volMounts' in args.payload)) throw new Error('invalid atomic held caller');
  if (snapshot && (args.op !== 'sandbox.start' || snapshot.hasLiveSecrets || (snapshot.hasVolMounts && !atomicHeld) || snapshot.hostId !== args.hostId)) throw new Error('invalid resident preparation');
  const buildArgs = snapshot ? { ...args,
    replayKnown: { ...snapshot, hasLiveSecrets: false, hasVolMounts: false },
    visibilityTimeoutS: startVisibilityTimeoutS(snapshot.diskGb, snapshot),
    payload: withStartShape(args.payload, snapshot),
  } : args;
  if (opts.readOnlyStart && args.op !== 'sandbox.start') throw new Error('read-only preparation requires sandbox.start');
  if (opts.mountedStart && (opts.readOnlyStart || args.op !== 'sandbox.start' || args.replayKnown || args.createBootSnapshot)) throw new Error('mounted preparation requires a late sandbox.start');
  if (opts.speculativeHeldStart && (!opts.readOnlyStart || args.op !== 'sandbox.start')) throw new Error('held speculation requires read-only start');
  // Early resident preparation may only READ. A concurrently attached volume
  // defers the entire build to admission rather than moving scratch or mounts
  // while capacity/ownership can still refuse this start.
  let heldStart: import('./vol/mounts').HeldStartRepoints | undefined;
  let heldSnapshot: import('./vol/mounts').MountedStartContext | undefined;
  const preparedAt = Date.now();
  const row = atomicHeld ? (async (): Promise<CommandRow> => {
    const mounts = await import('./vol/mounts');
    const ctx = mounts.residentHeldStartContext(args.sandboxId!, atomicHeld);
    if (!ctx) throw new Error('invalid held resident preparation');
    heldSnapshot = ctx;
    // All rows are held: no device descriptor, scratch write or metadata flush.
    const vol = await mounts.volMountsForCommand(db, args.sandboxId!, args.hostId, args.op, true,
      undefined, ctx, plan => { heldStart = plan; });
    const replay = await withEgressReplay(db, buildArgs);
    const id = `cmd_${ulid()}`;
    noteBootCommand(args.sandboxId, args.op, id); // bootOrgHint.ts, as commandRow
    return { id, hostId: args.hostId, sandboxId: args.sandboxId!, op: args.op,
      payload: withGuestSrso(args, withVmLimits(args, { ...(replay.payload as Record<string, unknown>), volMounts: [], volReportsInDone: true }, replay.orgId), replay),
      visibilityTimeoutS: startVisibilityTimeoutS(atomicHeld.diskGb, atomicHeld) + (vol.hasRw ? VOL_FLUSH_EXTRA_S : 0),
      status: 'pending', maxAttempts: args.maxAttempts ?? policyFor(args.op).maxAttempts };
  })() : commandRow(buildArgs, undefined, opts.readOnlyStart, opts.mountedStart, (plan) => { heldStart = plan; },
    opts.speculativeHeldStart ? (ctx) => { heldSnapshot = ctx; } : undefined);
  row.catch(() => {});
  const rebuild = () => commandRow(args, undefined, false, !!opts.speculativeHeldStart, (plan) => { heldStart = plan; });
  const ready = async () => (await row) ?? (await rebuild());
  const publicationSQL = async (command: CommandRow, claimWhere: SQL, reserve?: CapacityReservation, context?: import('./vol/mounts').MountedStartContext, prefix?: SQL, terminal = false): Promise<SQL> => {
  const mounts = heldStart || context ? await import('./vol/mounts') : null;
  const heldWrite = heldStart ? mounts!.heldStartRepointSQL(heldStart, sql`EXISTS (SELECT 1 FROM claimed)`) : null;
  if (reserve && (!snapshot || ((heldStart || context) && !atomicHeld))) throw new Error('atomic booking requires validated resident snapshot');
  const booking = reserve ? (await import('./scheduler')).capacityReservationSQL(args.hostId, atomicHeld ? { ...reserve, minVolV: Math.max(reserve.minVolV ?? 0, (await import('./vol/meta')).VOL_V_INLINE_META) } : reserve, sql`EXISTS (SELECT 1 FROM eligible)`) : null;
  return sql`
  WITH ${prefix ? sql`${prefix},` : sql``} ${context ? sql`held_owner AS MATERIALIZED (
      SELECT ${atomicHeld ? sql`*` : sql`id`} FROM ${sandboxes} WHERE id = ${args.sandboxId} AND ${claimWhere} FOR UPDATE ${atomicHeld ? sql`NOWAIT` : sql``}
    ), ${mounts!.heldStartSnapshotCTE(context, !!atomicHeld)},` : sql``} eligible AS (
    SELECT id FROM ${atomicHeld ? sql`held_owner` : sql`${sandboxes}`} WHERE id = ${args.sandboxId} AND ${claimWhere}
    ${context ? sql`AND (SELECT ok FROM held_valid)` : sql``}
    ${reserve ? sql`AND host_id = ${args.hostId}
      AND metadata IS NOT DISTINCT FROM ${JSON.stringify(snapshot!.metadata)}::jsonb
      ${atomicHeld ? sql`AND secrets_epoch = ${atomicHeld.secretsEpoch}
        AND NOT EXISTS (SELECT 1 FROM sandbox_scratch_disks WHERE id = ${args.sandboxId} AND state <> 'deleted')` : sql``}
      AND env_version = ${snapshot!.envVersion} AND cpu = ${snapshot!.cpu}
      AND ram_mb = ${snapshot!.ramMb} AND disk_gb = ${snapshot!.diskGb}
      AND coalesce(gpus, 0) = ${reserve.gpus ?? 0}
      AND vsock_cid IS NOT DISTINCT FROM ${snapshot!.vsockCid}
      ${atomicHeld ? sql`` : sql`AND NOT EXISTS (SELECT 1 FROM volume_mounts WHERE sandbox_id = ${args.sandboxId} AND unmounted_at IS NULL)`}
      AND NOT EXISTS (SELECT 1 FROM sandbox_secret_bindings WHERE sandbox_id = ${args.sandboxId} AND revoked_at IS NULL)` : sql``}
    ${atomicHeld ? sql`` : sql`FOR UPDATE`}
  )
  ${reserve ? sql`, booked AS (${booking!})` : sql``}
  , claimed AS (
    UPDATE ${sandboxes} SET state = 'starting', lifecycle_claimed_at = NOW()
     WHERE id IN (SELECT id FROM eligible) ${reserve ? sql`AND EXISTS (SELECT 1 FROM booked)` : sql``}
    RETURNING id
  )
  ${heldWrite ? sql`, held_repointed AS (${heldWrite})` : sql``}
  , inserted AS (
  INSERT INTO ${hostCommands} (id, host_id, sandbox_id, op, payload, status, visibility_timeout_s, max_attempts)
  SELECT ${command.id}, ${command.hostId}, c.id, ${command.op},
         ${JSON.stringify(command.payload)}::jsonb, ${command.status},
         ${command.visibilityTimeoutS}, ${command.maxAttempts}
    FROM claimed c
  RETURNING id
  ) SELECT id, false AS stale FROM inserted
  ${context && !terminal ? sql`UNION ALL SELECT NULL, true WHERE EXISTS (SELECT 1 FROM held_owner) AND NOT (SELECT ok FROM held_valid)` : sql``}
`;
};
  return {
    // The caller supplies the post-COMMIT owner/pool/input guards. Held
    // context uses the same NOWAIT layout validation and atomic repoints as
    // insertStartIfClaim; preparing it never writes or wakes the host.
    // reserve null: a start that books nothing (a hot-paused box's resume: its pause still holds its room,
    // hotPause.ts). Its caller's prefix carries every guard the booking's eligibility would have.
    terminalStartSQL: async (claimWhere: SQL, reserve: CapacityReservation | null, prefix?: SQL): Promise<SQL> => {
      if (!snapshot || !opts.readOnlyStart || args.op !== 'sandbox.start') throw new Error('invalid terminal START');
      if (!reserve && (atomicHeld || !prefix)) throw new Error('an unbooked terminal START needs its own guard and no held mounts');
      const command = (await ready())!;
      return publicationSQL(command, claimWhere, reserve ?? undefined, atomicHeld ? heldSnapshot : undefined, prefix, true);
    },
    insert: async () => {
      if (atomicHeld) throw new Error('atomic held preparation requires booking and claim');
      // Unfenced callers cannot use a speculative snapshot.
      await row;
      if (opts.speculativeHeldStart) heldStart = undefined;
      const command = opts.speculativeHeldStart ? await commandRow(args) : (await ready())!;
      // Ordinary prepared insert retains the pre-enqueue repoint contract.
      if (heldStart) await db.execute((await import('./vol/mounts')).heldStartRepointSQL(heldStart));
      return insertCommand(args, command);
    },
    insertStartIfClaim: async (claimWhere: SQL, reserve?: CapacityReservation): Promise<boolean> => {
      if (args.op !== 'sandbox.start' || !args.sandboxId) throw new Error('fenced enqueue requires a sandbox.start');
      if (atomicHeld && !reserve) throw new Error('atomic held preparation requires booking');
      let command = (await ready())!;
      if (heldSnapshot && !atomicHeld && Date.now() - preparedAt >= 100) {
        heldSnapshot = undefined; heldStart = undefined;
        command = (await rebuild())!;
      }
      // The final claim and its command are ONE autocommitted statement. A
      // stale token or tombstone produces no command; an INSERT failure also
      // rolls back the claim refresh. No retry and no wake before durability.
      const publish = async (context?: import('./vol/mounts').MountedStartContext) =>
        await db.execute(await publicationSQL(command, claimWhere, reserve, context)) as Array<{ id: string | null; stale: boolean }>;
      let rows: Array<{ id: string | null; stale: boolean }>;
      try { rows = await publish(heldSnapshot); }
      catch (e: any) {
        // A blocked owner/mount could leave the statement snapshot behind a
        // newly committed attach/policy edit. Never wait and reuse it. NOWAIT
        // loses only this optimization; the ordinary ordered path retries.
        if (atomicHeld && e?.code === '55P03') return false;
        throw e;
      }
      if (atomicHeld && (!rows.length || rows[0]?.stale)) return false;
      if (rows[0]?.stale) {
        // A read-only snapshot lost its race. No claim, repoint or command was
        // written; rebuild only now, with admission already owned.
        heldStart = undefined;
        command = (await commandRow(args, undefined, false, true, (plan) => { heldStart = plan; }))!;
        rows = await publish();
      }
      if (!rows.length) return false;
      wakeHost(args.hostId);
      return true;
    },
  };
}

type CommandRow = { id: string; hostId: string; sandboxId: string | null; op: string; payload: unknown; status: string; visibilityTimeoutS: number; maxAttempts: number };

/**
 * The org's own disk limits and NIC cap on a command that brings a VM up
 * (DISK_LIMIT_OPS), as `diskLimits: {mbps?, iops?}` and `netLimits: {mbps}`
 * (host-agent vm_disklimits.go), and on no other payload. Recomputed on every
 * enqueue, so a retry that copies an older payload follows the org's current
 * setting. It reads nothing: the org is the payload's (create, restore_clone)
 * or the one the replay read already returned (withEgressReplay, the resident
 * and mounted start rows). An org it cannot name, or any failure here, sends
 * the command without limits (the host's), never fails it.
 */
function withVmLimits(args: EnqueueArgs, payload: unknown, rowOrgId: string | undefined): unknown {
  if (!args.sandboxId || !DISK_LIMIT_OPS.has(args.op)) return payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  const { diskLimits: _disk, netLimits: _net, ...rest } = p;
  const unchanged = 'diskLimits' in p || 'netLimits' in p ? rest : payload;
  try {
    if (!anyOrgVmLimits()) return unchanged;
    const orgId = typeof p.orgId === 'string' && p.orgId ? p.orgId : rowOrgId;
    const disk = orgDiskLimits(orgId);
    const net = orgNetMbps(orgId);
    if (!disk && net === undefined) return unchanged;
    return { ...rest, ...(disk ? { diskLimits: disk } : {}), ...(net !== undefined ? { netLimits: { mbps: net } } : {}) };
  } catch {
    return unchanged;
  }
}

/**
 * `guestSrso: 'microcode'` on a command that brings a VM up (DISK_LIMIT_OPS) when its owner asks for the guest
 * kernel's microcode-only SRSO mitigation (config.ts guestSrsoMicrocodeEnabled), and on no other payload. The
 * host adds spec_rstack_overflow=microcode to that VM's command line if it cold-boots it and the host has the
 * microcode (host-agent guest_srso.go); a restore keeps the kernel its snapshot booted with.
 *
 * Never for a browser. Chromium runs as an unprivileged guest user in front of root-only secrets (the captcha
 * token, the restricted-CDP filter), so a browser's guest keeps Safe RET: a sandbox whose row carries
 * metadata.browser_id (only the browsers service writes it, cdpClose.ts isBrowserSandbox), and a template
 * builder whose capture is a browser template's (args.guestSrsoOwner, seedBaker.ts). A builder without that
 * owner, a command whose sandbox row was not read, or an org this cannot name sends none. Recomputed on every
 * enqueue (a retry follows the current setting); a payload's own guestSrso is dropped first. Never throws.
 */
export function withGuestSrso(args: EnqueueArgs, payload: unknown, replay: { orgId?: string; metadata?: unknown; rowRead?: boolean }): unknown {
  if (!args.sandboxId || !DISK_LIMIT_OPS.has(args.op)) return payload;
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const p = payload as Record<string, unknown>;
  const { guestSrso: _previous, ...rest } = p;
  const unchanged = 'guestSrso' in p ? rest : payload;
  try {
    let ask: boolean;
    if (args.guestSrsoOwner) {
      const owner = args.guestSrsoOwner;
      ask = !owner.browser && (owner.ask ?? guestSrsoMicrocodeEnabled(owner.orgId));
    } else {
      if (!replay.rowRead) return unchanged;
      const meta = replay.metadata as { browser_id?: unknown; snapshotBuilder?: unknown } | null | undefined;
      if (typeof meta?.browser_id === 'string' || meta?.snapshotBuilder === true) return unchanged;
      const orgId = typeof p.orgId === 'string' && p.orgId ? p.orgId : replay.orgId;
      if (!orgId) return unchanged;
      ask = guestSrsoMicrocodeEnabled(orgId);
    }
    return ask ? { ...rest, guestSrso: 'microcode' } : unchanged;
  } catch {
    return unchanged;
  }
}

/** The row enqueueHostCommand inserts, with the reads it takes to build it. */
async function commandRow(args: EnqueueArgs, tx?: any): Promise<CommandRow>;
async function commandRow(args: EnqueueArgs, tx: any, readOnlyStart: boolean | undefined, mountedStart?: boolean, deferHeldStart?: (plan: import('./vol/mounts').HeldStartRepoints) => void, speculativeHeld?: (ctx: import('./vol/mounts').MountedStartContext) => void): Promise<CommandRow | null>;
async function commandRow(args: EnqueueArgs, tx?: any, readOnlyStart = false, mountedStart = false, deferHeldStart?: (plan: import('./vol/mounts').HeldStartRepoints) => void, speculativeHeld?: (ctx: import('./vol/mounts').MountedStartContext) => void): Promise<CommandRow | null> {
  const id = `cmd_${ulid()}`;
  // A boot a route noted for the one-trip completion (bootOrgHint.ts): its command id. A no-op otherwise.
  noteBootCommand(args.sandboxId, args.op, id);
  const policy = policyFor(args.op);
  const dbOrTx = tx ?? db;
  const sizeNeeded = args.visibilityTimeoutS === undefined && !!args.sandboxId
    && (PREFAULT_GATED_OPS.has(args.op) || STAGE_FENCED_OPS.has(args.op) || S3_OFFLOAD_OPS.has(args.op));
  // The egress replay and the size read are independent reads of one sandbox.
  // Outside a caller's transaction they go out together: one round trip, not
  // two. Prod 2026-11-01: a resume's enqueue was p50 61 ms, three to four
  // sequential ~17 ms trips to the database. The replay is called first, so
  // the order the two queries are issued in is unchanged. The size read never
  // rejects (it degrades), so a replay refusal leaves nothing unhandled.
  // Inside a transaction both stay in order on its one connection.
  const t0 = performance.now();
  const timed = <T>(name: string, p: Promise<T>): Promise<T> => {
    if (!args.phase) return p;
    const t = performance.now();
    return p.then((v) => { args.phase!(name, performance.now() - t); return v; });
  };
  // Late mounted START takes the ordinary boot locks. Early held speculation
  // shares its read but explicitly disables locks and rejects device work.
  const startContextP = (mountedStart || speculativeHeld) && args.sandboxId
    ? import('./vol/mounts').then((m) => m.mountedStartContext(dbOrTx, args.sandboxId!, args.hostId, !!speculativeHeld)) : null;
  const replayP = startContextP
    ? startContextP.then((ctx) => withEgressReplay(dbOrTx, args, { row: ctx.data.startReplay }))
    : withEgressReplay(dbOrTx, args);
  const sizedEarly = sizeNeeded && !tx ? sizeAwareVisibilityS(dbOrTx, args.sandboxId!, args.op) : null;
  const replay = await replayP;
  if (readOnlyStart && replay.volMounts) {
    if (!speculativeHeld || !startContextP) return null;
    const ctx = await startContextP;
    if (!(await import('./vol/mounts')).canSpeculateHeldStart(ctx)) return null;
    speculativeHeld(ctx);
  }
  args.phase?.('enq_replay', performance.now() - t0);
  // Scratch disk (scratchDisk.ts): a boot of a sandbox that has one carries
  // `scratch: {sizeGb}` so the host makes (or keeps) the file and attaches it,
  // and the row moves to that host. Only sandboxes with volume mounts can have
  // one (root volumes), so every other boot pays nothing.
  const scratchWanted = !!args.sandboxId && !!replay.volMounts && SCRATCH_BOOT_OPS.has(args.op)
    && replay.payload !== null && typeof replay.payload === 'object' && !Array.isArray(replay.payload);
  const scratchMove = () => import('./scratchDisk').then((m) => m.scratchForCommand(dbOrTx, args.sandboxId!, args.hostId));
  // The spawn transaction (the one caller that passes replayKnown) sends the
  // move with the reads below, not after them: it reads nothing they answer,
  // and waited for alone it was a round trip in every create with a mount
  // (cp-roundtrips create_mounts, prod 2026-11-03). Every failure there rolls
  // the whole spawn back, the move with it. Any other caller keeps the move
  // after the reads that can refuse the command.
  const scratchEarly = scratchWanted && tx && args.replayKnown
    ? args.createBootSnapshot ? Promise.resolve(args.createBootSnapshot.scratch) : scratchMove()
    : null;
  scratchEarly?.catch(() => {}); // a refusal below wins; the transaction is rolled back either way
  let payload = replay.payload;
  if (args.op === 'template.build_from_git' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    payload = { ...payload, gitCloneFailureReason: cfgBool(K.GIT_CLONE_FAILURE_REASON) };
  }
  if (args.op === 'template.evict' && payload && typeof payload === 'object' && !Array.isArray(payload)) {
    payload = { ...payload, serializeTemplateEviction: cfgBool(K.TEMPLATE_EVICTION_SERIALIZED) };
  }
  // An explicit caller value always wins; only the table default is superseded.
  let visibilityTimeoutS = args.visibilityTimeoutS ?? policy.visibilityTimeoutS;
  let volRw: boolean | undefined;
  if (sizeNeeded) {
    const sized = await (sizedEarly ?? sizeAwareVisibilityS(dbOrTx, args.sandboxId!, args.op));
    visibilityTimeoutS = sized.s;
    volRw = sized.row ? sized.row.volRw === true : undefined;
    if (args.op === 'sandbox.start') payload = withStartShape(payload, sized.row);
    // The stops that do not go through sandboxStopAdmission.ts (a stop sent again, a duplicate address): the same rule.
    if (args.op === 'sandbox.stop' && Number(sized.row?.gpus) > 0) payload = { ...(payload as object), discardMemory: true };
  }
  // Volume mounts. Boot ops carry the sandbox's VolMounts (re-pointed at the
  // head) and ops that run a final commit get time for it — here, for the same
  // reason as the egress replay: sandbox.start alone has six call sites. Both
  // answers come from reads this function already makes; a sandbox without
  // mounts pays nothing. sandbox.delete is the one op with no such read, so it
  // alone probes (delete is no hot path).
  if (args.sandboxId && replay.volMounts && VOL_BOOT_OPS.has(args.op)
      && payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      && (payload as Record<string, unknown>).volMounts === undefined) {
    const vol = await timed('enq_vol', volMountsForCommand(dbOrTx, args.sandboxId, args.hostId, args.op, true, tx ? args.createBootSnapshot : undefined, startContextP ? await startContextP : undefined, deferHeldStart));
    // A create or start carries its mounted reports in its completion
    // (applied before its waiters wake: api/hosts.ts), one host round trip
    // fewer than each report sent first. An older host ignores the flag.
    if (vol.volMounts) {
      payload = { ...(payload as Record<string, unknown>), volMounts: vol.volMounts,
        ...(VOL_CARRY_REPORT_OPS.has(args.op) ? { volReportsInDone: true } : {}) };
    }
    volRw ??= vol.hasRw;
  }
  // The scratch disk's size (above). A caller's `scratch.from` (a fork's first boot) is kept.
  if (scratchWanted) {
    const scratch = await timed('enq_scratch', scratchEarly ?? scratchMove());
    if (scratch) {
      const given = (payload as Record<string, unknown>).scratch;
      const from = given && typeof given === 'object' ? (given as { from?: unknown }).from : undefined;
      payload = { ...(payload as Record<string, unknown>), scratch: { sizeGb: scratch.sizeGb, ...(typeof from === 'string' ? { from } : {}) } };
    }
  }
  if (args.sandboxId && args.visibilityTimeoutS === undefined && VOL_FLUSH_OPS.has(args.op)) {
    if (volRw === undefined && args.op === 'sandbox.delete') {
      volRw = (await volMountsForCommand(dbOrTx, args.sandboxId, args.hostId, args.op, false)).hasRw;
    }
    if (volRw) visibilityTimeoutS += VOL_FLUSH_EXTRA_S;
  }
  // Host data moved from dnah to platinum (infra/_migrate_steps.sh), but
  // persisted templates still carry the old absolute paths. Translate only
  // these two template fields at the common enqueue boundary, including the nested cold-boot fallback.
  if (cfgBool('flags.legacy_template_paths') && payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    const fields = { ...payload } as Record<string, unknown>;
    const targets = [fields];
    const cold = fields.coldFallback;
    if (cold !== null && typeof cold === 'object' && !Array.isArray(cold)) {
      fields.coldFallback = { ...cold };
      targets.push(fields.coldFallback as Record<string, unknown>);
    }
    for (const target of targets) {
      for (const key of ['kernelPath', 'rootfsPath']) {
        const path = target[key];
        const prefix = '/var/dnah/data/templates/';
        if (typeof path !== 'string' || !path.startsWith(prefix)) continue;
        const suffix = path.slice(prefix.length);
        if (suffix.split('/').some(part => !part || part === '.' || part === '..')) continue;
        target[key] = '/var/platinum/data/templates/' + suffix;
      }
    }
    payload = fields;
  }
  payload = withVmLimits(args, payload, replay.orgId);
  payload = withGuestSrso(args, payload, replay);
  return {
    id,
    hostId: args.hostId,
    sandboxId: args.sandboxId ?? null,
    op: args.op,
    payload,
    status: 'pending',
    visibilityTimeoutS,
    maxAttempts:        args.maxAttempts        ?? policy.maxAttempts,
  };
}

async function insertCommand(args: EnqueueArgs, command: CommandRow, tx?: any): Promise<string> {
  const dbOrTx = tx ?? db;
  const id = command.id;

  // cas.gc is a host-wide idempotent sweep. The partial unique index on
  // (host_id) for pending/in_progress cas.gc rows is the authority here:
  // concurrent CP processes can both get this far, and only one INSERT may
  // win. Do not apply this to any other operation. Returning the existing id
  // keeps callers' command/audit semantics intact while avoiding a duplicate
  // queue row. A retry remains the same row and therefore remains visible to
  // the normal retry/reconciliation machinery.
  if (args.op === 'cas.gc') {
    const inserted = await dbOrTx.insert(hostCommands)
      .values(command)
      .onConflictDoNothing()
      .returning({ id: hostCommands.id });
    if (inserted.length) {
      if (!tx) wakeHost(args.hostId);
      return inserted[0].id;
    }
    const existing = await dbOrTx.execute(sql`
      SELECT id FROM host_commands
       WHERE host_id = ${args.hostId}
         AND op = 'cas.gc'
         AND status IN ('pending', 'in_progress')
       ORDER BY created_at ASC
       LIMIT 1
    `);
    const existingId = (existing as Array<{ id: string }>)[0]?.id;
    if (!existingId) {
      // This is only possible if a conflicting row became terminal between
      // INSERT and SELECT. Retry once; the unique index still arbitrates races.
      const retried = await dbOrTx.insert(hostCommands)
        .values({ ...command, id: `cmd_${ulid()}` })
        .onConflictDoNothing()
        .returning({ id: hostCommands.id });
      if (retried.length) {
        if (!tx) wakeHost(args.hostId);
        return retried[0].id;
      }
      throw new Error(`cas.gc enqueue lost its unique-index winner for host ${args.hostId}`);
    }
    return existingId;
  }

  const ti = performance.now();
  await dbOrTx.insert(hostCommands).values(command);
  args.phase?.('enq_insert', performance.now() - ti);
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

/**
 * enqueueHostCommand, unless `existing` (a SELECT of one `id`) finds a row to
 * join: one statement, so the check and the insert share one snapshot and
 * cost one round trip. Inside the caller's transaction (who wakes the host
 * after COMMIT, as for enqueueHostCommand with a tx). Returns the joined row's
 * id, or the new one's. A lock the check relies on is sent before this is
 * called (inOrder), so the statement runs once it is held.
 */
export async function enqueueHostCommandUnless<O extends string>(
  argsIn: EnqueueIn<O>,
  tx: any,
  existing: SQL,
): Promise<{ id: string; joined: boolean }> {
  const args = argsIn as EnqueueArgs;
  if (args.op === 'cas.gc') throw new Error('enqueueHostCommandUnless: cas.gc has its own unique index');
  const command = await commandRow(args, tx);
  const cols = getTableColumns(hostCommands) as Record<string, any>;
  const keys = Object.keys(command);
  const names = sql.join(keys.map((k) => sql.identifier(cols[k].name)), sql`, `);
  const values = sql.join(keys.map((k) => sql`${cols[k].mapToDriverValue((command as Record<string, unknown>)[k])}::${sql.raw(cols[k].getSQLType())}`), sql`, `);
  const [sent] = inOrder(tx, [sql`
    WITH existing AS (${existing}),
    ins AS (
      INSERT INTO host_commands (${names})
      SELECT ${values} WHERE NOT EXISTS (SELECT 1 FROM existing)
      RETURNING id
    )
    SELECT (SELECT id FROM existing) AS joined, (SELECT id FROM ins) AS inserted`]);
  const rows = await sent as Array<{ joined: string | null; inserted: string | null }>;
  const row = rows[0];
  if (row?.joined) return { id: row.joined, joined: true };
  if (!row?.inserted) throw new Error(`enqueue of ${args.op} for ${args.sandboxId ?? args.hostId} inserted nothing`);
  return { id: row.inserted, joined: false };
}

