package main

// Build I/O isolation + concurrency cap.
//
// STRUCTURAL GUARANTEE against the "heavy build I/O starves a guest boot past the
// 30s waitGuestReady deadline → cold boot fails" failure class.
//
// ROOT CAUSE: template builds (podman pull/export/build + mkfs.ext4 -d writing a
// 6-20 GB rootfs + tar extraction) and CAS chunk uploads/writes issue heavy disk
// I/O at the DEFAULT best-effort I/O priority — the SAME class a booting guest's
// virtio-vsock bring-up + first reads compete in. Under a build storm the guest's
// I/O is starved, its in-VM agent misses the 30s vsock deadline, and the cold boot
// flips to failed-start. Zero failures happen OUTSIDE the build-storm window.
//
// This is the SAME class as the backup fix (RC-4): `zstd -T0` CPU-starved serving
// VMs → nice/ionice -T2. Here it is DISK I/O, not CPU, but the remedy mirrors it.
//
// THE FIX (two structural layers, neither tunable — see feedback_no_slop_knobs):
//
//   1. I/O ISOLATION. Every build subprocess (the template-from-docker.sh handoff,
//      which fork-execs podman pull/export + tar + mkfs.ext4, AND the standalone
//      `podman build` steps) runs under `nice -n 10 ionice -c 3` — the IDLE I/O
//      class. The CFQ/BFQ/mq-deadline idle class is dispatched ONLY when no other
//      process wants the disk, so a guest boot's best-effort (default-class) I/O
//      ALWAYS preempts build I/O. The nice value likewise yields CPU. I/O class +
//      nice are inherited across fork AND exec AND sudo, so wrapping the top-level
//      command covers the whole podman/tar/mkfs process tree. In-process CAS
//      chunk reads/writes are lowered via ioprioSetIdleSelf() on their worker
//      threads (buildio_linux.go) since they aren't a subprocess we can prefix.
//
//   2. CONCURRENCY CAP. Command handling is one goroutine per command (main.go),
//      so builds were UNBOUNDED — a burst of template.build_from_* commands could
//      run N podman+mkfs storms at once and saturate the disk even ioniced (idle
//      class only helps vs. NON-build I/O; two idle builds still contend with each
//      other, and enough of them push aggregate latency up). buildGate caps
//      concurrent builds so a storm can't form in the first place.
//
// BACKSTOP (not fixed here, flagged for ops): the never-502 guard re-drives a
// contention-failed cold boot onto ANOTHER host. That backstop needs a 2nd healthy
// host — if node-2 is drained, node-1 is the only target and the re-drive has
// nowhere to land. See the report; do not rely on ionice alone while single-homed.

import (
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// ── Build pause-during-boot ──────────────────────────────────────────────────
// The LOAD-BEARING guard against build-vs-boot disk starvation. cgroup/ionice
// isolation leaks — podman delegates layer extraction to buildah scopes that
// escape pt-builds.slice into system.slice UNCAPPED (confirmed live 2026-07-08:
// Slice=system.slice, io.weight=100, cpu.max=max), and that uncapped I/O hangs a
// co-resident guest boot's virtio-blk reads → the guest never reaches vsock-ready
// → every new-project first session failed (~60s + failed-start) while its own
// per-project ppwarm build ran on the same host.
//
// Fix: run each build in its OWN process group (Setpgid) and, whenever a guest is
// in its cold-boot window (guestBooting), SIGSTOP the ENTIRE build process group —
// which reaches buildah/tar/mkfs regardless of which cgroup they escaped to,
// because signals follow process ancestry, not cgroups. SIGCONT the moment the
// last boot finishes. A cold boot needs only a few seconds of unstarved I/O; the
// build resumes right after and finishes a few seconds later (it's async/background
// — nothing user-facing waits on it). The watcher goroutine polls guestBooting at
// 100ms so the freeze tracks the boot window tightly.
//
// PAUSED TIME MUST NOT COUNT AGAINST THE BUILD DEADLINE (2026-07-22). A build's
// wall-clock budget is the CP's per-command visibility_timeout (1800s = 30 min,
// hostCommandPolicy.ts) measured against picked_at. But SIGSTOP-paused seconds
// tick that clock while the build makes ZERO progress — so a build paused enough
// (even solo, boot after boot) blows the 30-min budget, the reconciler marks its
// command 'failed' as a phantom "host-agent crash", and the build effectively dies
// mid network-heavy step (apt/pip/chromium). Verified live: a ppwarm build was
// killed ~30 min in during pip install purely because it kept getting frozen for
// co-resident boots. The remedy: track each build's CUMULATIVE paused duration and
// measure the build's own kill deadline on ACTIVE (unpaused) time, so freezing for
// boots can never kill it. A real absolute wall-clock ceiling still bounds a
// genuinely hung build. buildPause holds a pgroup's freeze state + a running total
// of paused time; pausedSince marks the start of the current freeze.
var (
	buildPGMu sync.Mutex
	buildPGs  = map[int]*buildPause{}
	// templateId → the set of build process-group ids currently running for it.
	// A single build shells out MULTIPLE subprocesses in sequence (podman build,
	// then template-from-docker.sh), each its own pgroup, so a template maps to a
	// SET. This is the load-bearing mapping for build CANCEL (template.build_cancel):
	// the CP knows only the templateId, so the host must resolve it to the live
	// pgroup(s) to SIGKILL. Populated/cleared alongside buildPGs in runLowPrioBuild
	// under the same mutex, so a cancel racing a subprocess handoff sees a coherent set.
	buildTplPGs = map[string]map[int]struct{}{}
)

type buildPause struct {
	stopped     bool          // currently SIGSTOPped
	pausedSince time.Time     // when the current freeze began (zero if running)
	pausedTotal time.Duration // cumulative time spent SIGSTOPped
}

// registerBuildPG records a build's process-group id so the pause watcher can
// freeze/thaw it, AND (when templateID is non-empty) indexes it under the
// template so template.build_cancel can find + SIGKILL it. Called right after
// the build subprocess starts. templateID may be "" for template-less builds
// (none today, but keeps the primitive general).
func registerBuildPG(pgid int, templateID string) {
	if pgid <= 1 {
		return
	}
	buildPGMu.Lock()
	buildPGs[pgid] = &buildPause{}
	if templateID != "" {
		if buildTplPGs[templateID] == nil {
			buildTplPGs[templateID] = map[int]struct{}{}
		}
		buildTplPGs[templateID][pgid] = struct{}{}
	}
	buildPGMu.Unlock()
}

// unregisterBuildPG drops a finished build's pgid (and thaws it first so a
// half-frozen tree never lingers if it exits mid-freeze). Also removes it from
// the per-template index; an empty template entry is deleted so the map can't grow.
func unregisterBuildPG(pgid int, templateID string) {
	if pgid <= 1 {
		return
	}
	buildPGMu.Lock()
	if bp := buildPGs[pgid]; bp != nil && bp.stopped {
		_ = syscall.Kill(-pgid, syscall.SIGCONT)
	}
	delete(buildPGs, pgid)
	if templateID != "" {
		if set := buildTplPGs[templateID]; set != nil {
			delete(set, pgid)
			if len(set) == 0 {
				delete(buildTplPGs, templateID)
			}
		}
	}
	buildPGMu.Unlock()
}

// cancelTemplateBuild SIGKILLs every live build for a templateId. Returns how many
// build roots it targeted; 0 means no build is currently running for that template
// (already finished, never started here, or a stale/duplicate cancel) — a SUCCESS
// for an idempotent cancel, not an error. The killed runLowPrioBuild returns an
// error → the build command completes 'failed', but the CP has already terminalized
// the template, so the completion is a no-op ratify against a non-'building' row.
//
// TWO kill mechanisms, because a process-group SIGKILL alone is NOT enough (verified
// live on prod 2026-07-22): `podman build`'s RUN step spawns buildah-oci-runtime,
// which launches the RUN command (`sh -c pip install …`) in its OWN new process
// group. So `kill(-pgid)` reaches the podman-build CLI but NOT the RUN-step tree —
// the container kept compiling after "cancel" reported success. The descendant
// escapes by process GROUP but is still reachable by PPID ANCESTRY. So we:
//  1. recursively SIGKILL the whole descendant tree of the build root PID (walk
//     /proc PPIDs) — this reaches the buildah runtime + the RUN-step processes
//     regardless of what group/cgroup they escaped to;
//  2. also SIGKILL the build root's process group — belt-and-braces for anything in
//     the leader's own group.
//
// SIGCONT first (both) so a boot-frozen tree can actually die.
func cancelTemplateBuild(templateID string) int {
	if templateID == "" {
		return 0
	}
	buildPGMu.Lock()
	roots := make([]int, 0, len(buildTplPGs[templateID]))
	for pgid := range buildTplPGs[templateID] {
		roots = append(roots, pgid) // pgid == the build root pid (group leader)
	}
	buildPGMu.Unlock()
	for _, root := range roots {
		// Thaw first so a SIGSTOPped (paused-for-boot) tree can receive the kill.
		_ = syscall.Kill(-root, syscall.SIGCONT)
		_ = syscall.Kill(root, syscall.SIGCONT)
		// (1) whole descendant tree by PPID — reaches escaped-group RUN-step procs.
		for _, pid := range descendantPIDs(root) {
			_ = syscall.Kill(pid, syscall.SIGCONT)
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		// (2) the root's process group — belt-and-braces.
		_ = syscall.Kill(-root, syscall.SIGKILL)
		_ = syscall.Kill(root, syscall.SIGKILL)
	}
	return len(roots)
}

// descendantPIDs returns root plus every transitive child PID, discovered by
// scanning /proc for each process's PPID. Returned deepest-last isn't guaranteed,
// but the caller SIGKILLs every pid so order doesn't matter (a killed parent can't
// reap-and-hide a child before we signal it — we already have the full snapshot).
// Best-effort: /proc entries that vanish mid-scan are skipped. Linux-only shape;
// on a dev box without a build running this simply returns [root].
func descendantPIDs(root int) []int {
	// Build child map: ppid → []pid from /proc/<pid>/stat field 4 (PPID).
	children := map[int][]int{}
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return []int{root}
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue // non-pid /proc entry
		}
		ppid := readPPID(pid)
		if ppid > 0 {
			children[ppid] = append(children[ppid], pid)
		}
	}
	// BFS from root.
	out := []int{root}
	queue := []int{root}
	seen := map[int]bool{root: true}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		for _, c := range children[p] {
			if !seen[c] {
				seen[c] = true
				out = append(out, c)
				queue = append(queue, c)
			}
		}
	}
	return out
}

// readPPID parses the parent PID from /proc/<pid>/stat. The stat format is
// "<pid> (<comm>) <state> <ppid> …" but comm can contain spaces AND parens, so we
// index off the LAST ')' — everything after it is space-delimited fixed fields,
// and PPID is the 2nd of those. Returns 0 on any parse failure or vanished proc.
func readPPID(pid int) int {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0
	}
	s := string(b)
	rp := strings.LastIndexByte(s, ')')
	if rp < 0 || rp+2 >= len(s) {
		return 0
	}
	fields := strings.Fields(s[rp+2:]) // [state, ppid, pgrp, …]
	if len(fields) < 2 {
		return 0
	}
	ppid, err := strconv.Atoi(fields[1])
	if err != nil {
		return 0
	}
	return ppid
}

// pausedSoFar returns a build pgroup's cumulative paused duration, INCLUDING the
// currently-open freeze if it's paused right now. The deadline monitor extends the
// build's active-time budget by exactly this, so freezing for boots never counts
// against the build. Unknown pgid → 0 (build already unregistered/finished).
func pausedSoFar(pgid int) time.Duration {
	buildPGMu.Lock()
	defer buildPGMu.Unlock()
	bp := buildPGs[pgid]
	if bp == nil {
		return 0
	}
	total := bp.pausedTotal
	if bp.stopped && !bp.pausedSince.IsZero() {
		total += time.Since(bp.pausedSince)
	}
	return total
}

// runBuildPauseWatcher freezes every registered build process group while any
// guest is booting and thaws them otherwise, accumulating each pgroup's paused
// duration so the deadline monitor can exclude it. One instance, started at boot.
func runBuildPauseWatcher() {
	for {
		time.Sleep(100 * time.Millisecond)
		booting := guestBooting()
		now := time.Now()
		buildPGMu.Lock()
		for pgid, bp := range buildPGs {
			switch {
			case booting && !bp.stopped:
				if syscall.Kill(-pgid, syscall.SIGSTOP) == nil {
					bp.stopped = true
					bp.pausedSince = now
				}
			case !booting && bp.stopped:
				if syscall.Kill(-pgid, syscall.SIGCONT) == nil {
					bp.stopped = false
					if !bp.pausedSince.IsZero() {
						bp.pausedTotal += now.Sub(bp.pausedSince)
						bp.pausedSince = time.Time{}
					}
				}
			}
		}
		buildPGMu.Unlock()
	}
}

// Build deadline ceilings (host-side, self-enforced — NOT env knobs).
//
//	buildActiveCeiling — a build is killed when its ACTIVE (unpaused) runtime
//	  exceeds this. Paused-for-boot seconds are added back before the check, so a
//	  build that's only slow because it kept getting frozen for boots is NEVER
//	  killed for it. 45 min of genuine build progress is far past any real
//	  apt/pip/podman/mkfs step; a build still running that long of ACTIVE work is
//	  hung (a wedged network fetch, a runaway RUN) and should die so its command
//	  goes 'failed' → the CP marks the template failed via /commands/complete.
//	buildWallCeiling — absolute wall-clock backstop regardless of pause
//	  accounting, so a pathologically boot-storm-paused build can't linger on the
//	  host literally forever holding a build slot. Generous headroom over the
//	  active ceiling.
const (
	buildActiveCeiling = 45 * time.Minute
	buildWallCeiling   = 90 * time.Minute
)

// buildGate bounds how many template builds run concurrently on this host. Builds
// are the disk-I/O-heaviest thing the host does (mkfs.ext4 -d writes the entire
// 6-20 GB rootfs, tar extracts the whole tree). Even ioniced to idle, two builds
// still contend with EACH OTHER; a burst of them pushes aggregate disk latency up
// enough that a co-resident guest boot's own I/O (best-effort, so it wins vs. the
// idle builds, but still shares the queue's total throughput ceiling) can stretch.
// Capping concurrency keeps the storm from forming.
//
// 2 (not 1): serializing builds entirely would needlessly slow the common
// two-tenant-building case and there is ample CPU/RAM headroom (one host = 96
// vcpu / 377 GB); 2 lets a second build proceed while still bounding the disk
// pressure to a level the idle-class ordering comfortably absorbs. Builds that
// exceed the cap simply queue on this channel — they are async (own goroutine)
// so nothing user-facing blocks; the command just completes a little later.
//
// Buffered channel as a counting semaphore: acquire = send, release = receive.
var buildGate = make(chan struct{}, 2)

// acquireBuildSlot takes a build concurrency slot AND yields the disk to any
// in-flight cold boot before returning. A booting guest needs only a few seconds
// of unstarved virtio-blk I/O to reach vsock-ready; a podman build's tar-extract +
// layer writes saturate the disk queue enough to push those reads past the ready
// deadline and fail the boot 4/4 (the 2026-07-08 new-project first-session failure:
// comp kicks a per-project ppwarm build on the SAME host as the first boot). ionice
// idle-class ordering was NOT sufficient — the failure is aggregate disk latency,
// not scheduling priority. So we hold the build's HEAVY phase off while a guest is
// booting, bounded so a build can never starve indefinitely (a boot window is a few
// seconds; the cap keeps a pathological boot-storm from blocking builds forever).
func acquireBuildSlot() {
	buildGate <- struct{}{}
	deadline := time.Now().Add(20 * time.Second)
	for guestBooting() && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
}
func releaseBuildSlot() { <-buildGate }

// archiveGate bounds concurrent sandbox archive + backup operations on this host.
// Each is a tar+zstd of a multi-GB rootfs FOLLOWED BY a multi-GB S3 upload. Run
// unbounded (the pre-2026-07-21 state), a burst — the disk-pressure archive
// firing every 10 s while uploads are slow, or many backups coming due at once —
// piles DOZENS of concurrent uploads onto the host NIC. The NIC saturates, every
// upload blows its deadline ("s3.upload PUT: context deadline exceeded"), the
// local .tar.zst is never freed so disk stays full, and the reconciler queues
// STILL MORE archives: a self-reinforcing storm that pegged all 48 cores and
// starved guest boots into runtime_not_ready_timeout (the 2026-07-21 incident).
//
// Cap = 2 (shared across archive AND backup, since both hit the same disk+NIC):
// enough that two tenants' captures make progress, few enough that concurrent
// uploads each get real NIC bandwidth and finish within their deadline. Excess
// ops queue on the channel — each runs in its own command goroutine (handle()),
// so nothing user-facing blocks; the capture just completes a little later.
var archiveGate = make(chan struct{}, 2)

func acquireArchiveSlot() { archiveGate <- struct{}{} }
func releaseArchiveSlot() { <-archiveGate }

// heavyOpsGate bounds concurrent heavy S3/CAS byte-movers that were NOT covered
// by archiveGate (uploads) or buildGate (builds): CAS materialize on cold create,
// cross-host snap fetch, replica warm, warm-resume S3 fetch, unarchive/restore
// downloads + extracts, chunk-upload, and template patch. These are the exact
// FAILOVER-STORM vector — a host dies and the CP re-homes N sandboxes onto a
// peer, firing N concurrent multi-GB downloads that saturate the NIC so every
// one deadlines and RECOVERY ITSELF fails, the same shape as the 2026-07-21
// archive storm. Kept SEPARATE from archiveGate so a background archive burst
// can't block a foreground user resume (and vice-versa); max concurrent NIC
// byte-movers is now archiveGate(2) + heavyOpsGate(2) + buildGate(2) = 6, far
// under the ~21 that stormed. Excess ops queue on the channel — each runs in its
// own command goroutine (handle()), so nothing user-facing blocks.
var heavyOpsGate = make(chan struct{}, 2)

func acquireHeavyOp() { heavyOpsGate <- struct{}{} }
func releaseHeavyOp() { <-heavyOpsGate }

// heavyOp runs f under the heavy-ops gate, scoped tightly to the byte-moving call
// (not the whole command) so create/start don't serialize their post-fetch boot.
// defer-releases so a panic in f can't leak the slot.
func heavyOp(f func() error) error {
	acquireHeavyOp()
	defer releaseHeavyOp()
	return f()
}

// podmanCgroupParentArgs places podman's build cgroups (INCLUDING the transient
// buildah layer-build stages) under pt-builds.slice via the cgroupfs manager so
// they inherit its low IOWeight (10) + CPUQuota cap.
//
// CRITICAL (isolated on prod 2026-07-08): wrapping the `podman build` PROCESS in
// pt-builds.slice via systemd-run does NOT cap the actual work. With the default
// systemd cgroup manager, podman delegates layer extraction to buildah stages that
// systemd registers as SEPARATE `crun-buildah-*.scope` units under system.slice
// with DEFAULT io.weight (100) and NO cpu cap — they ESCAPE the parent scope's
// slice entirely (confirmed live: a running buildah scope showed Slice=system.slice,
// io.weight=100, cpu.max=max). --cgroup-manager=cgroupfs makes podman write its
// cgroups directly under --cgroup-parent (no per-stage systemd scope), landing
// every build cgroup in pt-builds.slice. This is a defence-in-depth layer; the
// LOAD-BEARING guard against build-vs-boot starvation is pauseBuildsForBoot (below),
// which SIGSTOPs the whole build process group while a guest is booting.
// Gated on useBuildSlice (probed at startup — no-op on dev boxes without the slice).
//
// CRITICAL (isolated on prod 2026-07-22, was breaking ~100% of builds): the parent
// MUST be a LEAF CHILD of the slice ("pt-builds.slice/build"), NEVER the slice
// itself. pt-builds.slice is a systemd-managed slice: because it carries resource
// controls (CPUWeight/CPUQuota/IOWeight), systemd enables controllers in its
// cgroup.subtree_control (observed: "cpu io memory"), which makes it a NON-LEAF
// cgroup. cgroup v2's "no internal processes" rule then FORBIDS placing any process
// directly in it, so crun's `write /sys/fs/cgroup/pt-builds.slice/cgroup.procs`
// returns EBUSY ("Device or resource busy") and the build dies — surfacing either
// as `exit status 1` at container creation or, a beat later, `container exited on
// killed`. Nesting one level down into a leaf we own sidesteps the rule while keeping
// every build process UNDER pt-builds.slice, so the CPU/IO cap is fully preserved
// (verified live: build proc host cgroup = 0::/pt-builds.slice/b-<n>).
//
// CRITICAL #2 (isolated on prod 2026-07-23): the leaf MUST be UNIQUE PER BUILD, never a
// shared fixed name. crun writes each build's procs DIRECTLY into --cgroup-parent (no
// per-container sub-cgroup, confirmed by the EBUSY path above), so two concurrent builds
// pointed at the SAME leaf land in the SAME cgroup. When either build finishes, crun's
// cgroup-v2 teardown does `cgroup.kill` on that shared cgroup and SIGKILLs the OTHER
// build's processes → `container exited on killed` (proven: bpftrace showed build B's
// crun killing build A's sleep/sh). Kortix warm-pool builds run buildGate-many at once,
// so a shared leaf cross-killed them constantly. A per-build leaf keyed on the wall clock
// gives each build its own cgroup that only its own crun ever tears down. crun rmdir's it
// on exit; a crashed build leaves an empty dir (harmless, cleared on slice teardown).
var buildLeafSeq atomic.Uint64

func podmanCgroupParentArgs() []string {
	if !useBuildSlice() {
		return nil
	}
	// time.Now() for human-readable ordering + an atomic counter so two builds that
	// start within the same nanosecond STILL get distinct leaves (collision would
	// re-introduce the cross-kill this guards against).
	leaf := fmt.Sprintf("pt-builds.slice/b-%d-%d", time.Now().UnixNano(), buildLeafSeq.Add(1))
	return []string{"--cgroup-manager=cgroupfs", "--cgroup-parent=" + leaf}
}

// lowPrioBuildCommand builds an *exec.Cmd for a build subprocess wrapped so its
// (and its whole child process tree's) disk I/O AND CPU can NEVER starve a
// co-resident guest boot — specifically the virtio-fs vhost-user handshake that
// gates CH's --vsock bind (root cause, 2026-07-07):
//
//		systemd-run --scope --slice=pt-builds.slice -- nice -n 10 ionice -c 3 [sudo] <argv...>
//
//	  - --slice=pt-builds.slice = CPU CGROUP CAP. This is the fix for the failure
//	    #71 could NOT prevent: nice -n 10 is only a weak scheduler *yield*, so under
//	    a build storm the podman/mkfs tree still grabbed enough CPU to starve
//	    virtiofsd's answer to CH's vhost-user handshake → CH stalled before binding
//	    --vsock → the guest never went vsock-ready → 31s timeout → failed-start.
//	    pt-builds.slice pins the ENTIRE build workload to CPUWeight=50 + CPUQuota=50%
//	    (vs pt-vms.slice's CPUWeight=10000 that now also shelters virtiofsd), so a
//	    build can never win CPU against a booting VM. The scope is transient +
//	    --collect (auto-GC'd on exit); a unique per-launch unit name avoids the
//	    systemd deactivation-window name collision (same reason launchCH suffixes).
//	  - ionice -c 3 = IDLE I/O class: the kernel dispatches this process's block I/O
//	    only when no best-effort/RT process wants the disk. A booting guest's reads
//	    run at the default best-effort class → they always preempt the build.
//	  - nice -n 10 = lower CPU priority so build CPU (podman/tar/mkfs) also yields
//	    WITHIN the build slice (kept as belt-and-braces alongside the cgroup cap).
//	  - sudo (when we aren't root) is placed AFTER nice/ionice so the wrappers apply
//	    to sudo and are inherited by its child. sudo preserves niceness and I/O class
//	    across the exec, and podman/tar/mkfs inherit them in turn.
//
// FALLBACK (dev box / slice not loaded): if pt-builds.slice isn't loaded we drop
// the slice wrapper and keep just nice/ionice — identical to the pre-fix behaviour,
// so local builds and un-provisioned hosts still work (without the CPU shield, which
// only matters on a live multi-tenant host anyway). Gated on useBuildSlice (probed
// in initLaunchMode) so we never wrap in a slice systemd would synthesise EMPTY —
// which would look protected but carry none of the CPU cap properties.
//
// The caller's cmd.Env / cmd.Dir / CombinedOutput() all work unchanged: `systemd-run
// --scope` runs the command as a child of THIS process (not a detached unit), so it
// inherits our environment, working dir, and wires stdout/stderr straight through.
func lowPrioBuildCommand(argv ...string) *exec.Cmd {
	nicedArgv := append([]string{"nice", "-n", "10", "ionice", "-c", "3"}, argv...)
	var cmd *exec.Cmd
	if !useBuildSlice() {
		cmd = exec.Command(nicedArgv[0], nicedArgv[1:]...)
	} else {
		unitName := fmt.Sprintf("pt-build-%d", time.Now().UnixNano())
		full := append([]string{
			"systemd-run",
			"--scope", "--quiet", "--collect",
			"--unit=" + unitName,
			"--slice=pt-builds.slice",
			"--",
		}, nicedArgv...)
		cmd = exec.Command(full[0], full[1:]...)
	}
	// Own process group so pauseBuildsForBoot can SIGSTOP the WHOLE build tree
	// (podman → buildah → tar/mkfs) with one signal to -pgid, reaching even the
	// buildah scopes that escape pt-builds.slice into system.slice.
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.Setpgid = true
	return cmd
}

// runLowPrioBuild runs a build command to completion, registering its process
// group with the pause watcher for the duration so it's frozen while any guest
// is booting. Returns combined stdout+stderr, like cmd.CombinedOutput().
//
// A deadline monitor enforces the build's own kill ceiling on ACTIVE (unpaused)
// time: paused-for-boot seconds are added back before the check, so a build that's
// slow only because it kept getting frozen for boots is NEVER killed for it. This
// is what stops the 2026-07-22 failure where a build was killed ~30 min in during
// pip install purely because it had been paused past the CP's visibility timeout.
// A hung build (active runtime > ceiling, or absolute wall-clock past the backstop)
// IS killed — SIGKILL the whole pgroup — and the returned error propagates up so
// the command completes 'failed' → /commands/complete marks the template failed
// (the CP wedge-reaper is a backstop, not the primary path).
func runLowPrioBuild(cmd *exec.Cmd) ([]byte, error) {
	return runLowPrioBuildTemplate("", nil, cmd)
}

// runLowPrioBuildTemplate is runLowPrioBuild with the templateId threaded through
// so the process group is indexed for template.build_cancel AND (when sink != nil)
// its output is STREAMED incrementally to the CP as it's produced — instead of only
// being returned at completion. Streaming is what turns the admin build panel from
// "Build queued — waiting for the first output…" (for the whole 30-46 min of a heavy
// kortix build) into a live apt/pip feed within seconds. Best-effort: a failed
// stream POST never affects the build; the final buildLogs in /commands/complete is
// still authoritative. sink is called from a single goroutine with each newly-flushed
// tail of combined stdout+stderr, cut on LINE boundaries (except the final flush) so
// per-chunk redaction + phase-detection never split a secret or a marker mid-token.
func runLowPrioBuildTemplate(templateID string, sink func([]byte), cmd *exec.Cmd) ([]byte, error) {
	var buf syncBuffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	if err := cmd.Start(); err != nil {
		return buf.Bytes(), err
	}
	// The child leads its own process group (Setpgid), so pgid == child pid.
	pgid := cmd.Process.Pid
	registerBuildPG(pgid, templateID)
	defer unregisterBuildPG(pgid, templateID)

	start := time.Now()
	done := make(chan struct{})
	// Log streamer: poll the shared buffer and hand newly-produced output to the
	// sink. Runs only when a sink is wired (build fns that carry a templateId). A
	// short 1.5s cadence keeps the panel feeling live without hammering the CP.
	//
	// FLUSHES ON LINE BOUNDARIES (load-bearing, NOT cosmetic). The sink redacts
	// secrets + derives the build phase per chunk, and both operate line-by-line: a
	// secret (`Authorization: Bearer <tok>`) or a phase marker (`mkfs.ext4`) split
	// across two chunks would match NEITHER half — a redaction MISS leaks the raw
	// token into the streamed build_logs, and a phase marker miss stalls the phase
	// readout. So on each tick we only ship up to the LAST newline and keep the
	// partial trailing line buffered (advance the cursor only past the newline). The
	// FINAL flush (after the process exits — no more writes possible) ships whatever
	// remains, newline-terminated or not, so a build whose last line lacks a newline
	// still streams its tail. snapshotFrom copies under the lock → race-free vs the
	// exec writer goroutine.
	// streamDone is closed by the streamer AFTER its terminal flush, so the caller
	// waits for the last output to be shipped before returning (else a fast build
	// returns before the final flush runs and its tail is lost). nil when no sink.
	var streamDone chan struct{}
	if sink != nil {
		streamDone = make(chan struct{})
		go func() {
			defer close(streamDone)
			t := time.NewTicker(1500 * time.Millisecond)
			defer t.Stop()
			sent := 0
			// flush ships buffered output past `sent`. wholeLines=true trims to the
			// last newline (keeps a partial trailing line for next time); false ships
			// everything (the terminal flush, when no more writes can arrive).
			flush := func(wholeLines bool) {
				chunk, _ := buf.snapshotFrom(sent)
				if len(chunk) == 0 {
					return
				}
				if wholeLines {
					if nl := lastNewline(chunk); nl >= 0 {
						chunk = chunk[:nl+1]
					} else {
						return // no complete line yet — wait for more
					}
				}
				sent += len(chunk)
				sink(chunk)
			}
			for {
				select {
				case <-done:
					flush(false) // terminal: ship the remainder, partial line included
					return
				case <-t.C:
					flush(true) // mid-build: whole lines only
				}
			}
		}()
	}
	var killed atomicBool
	// Deadline monitor: poll active runtime = wall − pausedSoFar and kill the
	// whole process group if it blows the active ceiling (or the absolute wall
	// backstop). Excluding pausedSoFar is the load-bearing bit — freezing for
	// boots extends the effective deadline by exactly the frozen duration.
	go func() {
		t := time.NewTicker(5 * time.Second)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case now := <-t.C:
				wall := now.Sub(start)
				active := wall - pausedSoFar(pgid)
				if active > buildActiveCeiling || wall > buildWallCeiling {
					killed.set()
					// Kill the WHOLE tree (podman → buildah → tar/mkfs), including
					// scopes that escaped into system.slice — signals follow process
					// ancestry. SIGCONT first so a frozen tree can actually die.
					_ = syscall.Kill(-pgid, syscall.SIGCONT)
					_ = syscall.Kill(-pgid, syscall.SIGKILL)
					return
				}
			}
		}
	}()
	err := cmd.Wait()
	close(done)
	// Wait for the streamer's terminal flush so the last output is shipped before we
	// return (and the goroutine can't outlive the call). No-op when there's no sink.
	if streamDone != nil {
		<-streamDone
	}
	if killed.get() {
		active := time.Since(start) - pausedSoFar(pgid)
		return buf.Bytes(), fmt.Errorf("build killed: exceeded active-time ceiling %s (active≈%s, wall=%s, paused excluded) — treated as hung; %w",
			buildActiveCeiling.Round(time.Minute), active.Round(time.Second), time.Since(start).Round(time.Second), err)
	}
	return buf.Bytes(), err
}

// lastNewline returns the index of the last '\n' in b, or -1 if there is none.
// Used by the log streamer to flush only complete lines (see runLowPrioBuildTemplate).
func lastNewline(b []byte) int {
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] == '\n' {
			return i
		}
	}
	return -1
}

// atomicBool is a tiny lock-free flag for the deadline monitor ↔ waiter handoff.
type atomicBool struct{ v int32 }

func (b *atomicBool) set()      { atomic.StoreInt32(&b.v, 1) }
func (b *atomicBool) get() bool { return atomic.LoadInt32(&b.v) == 1 }

// syncBuffer is a tiny mutex-guarded bytes.Buffer so the shared Stdout/Stderr
// writer is safe when the exec package writes from its copy goroutines.
type syncBuffer struct {
	mu  sync.Mutex
	buf []byte
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	b.buf = append(b.buf, p...)
	b.mu.Unlock()
	return len(p), nil
}
func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf
}

// snapshotFrom returns a COPY of the buffered bytes from `off` onward, taken under
// the lock, so the log streamer can read the growing buffer concurrently with the
// exec copy goroutine's Write (which appends and may realloc the backing array).
// Returning a copy — not a subslice of b.buf — is what makes the concurrent read
// race-free (Bytes() shares the backing array and is only safe to call after Wait,
// when no writer is left). Also returns the current length so the caller can
// advance its cursor. off past the end → empty copy, unchanged length.
func (b *syncBuffer) snapshotFrom(off int) ([]byte, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := len(b.buf)
	if off >= n {
		return nil, n
	}
	out := make([]byte, n-off)
	copy(out, b.buf[off:])
	return out, n
}

// maybeSudo prepends sudo to argv when the host-agent isn't already root. Build
// subprocesses (Cloud Hypervisor / podman / chroot / mkfs) need privileges; the
// call sites used to inline this. Centralised so lowPrioBuildCommand callers stay
// one-liners and the sudo/nice/ionice ordering is consistent everywhere.
func maybeSudo(argv []string) []string {
	if os.Geteuid() != 0 {
		return append([]string{"sudo"}, argv...)
	}
	return argv
}
