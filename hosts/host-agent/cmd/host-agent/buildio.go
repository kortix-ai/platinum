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
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"runtime"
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
	emptied := false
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
				emptied = true
			}
		}
	}
	buildPGMu.Unlock()
	// Drop the resource baseline once the template's LAST build pgroup is gone.
	// Done after releasing buildPGMu (forgetBuildProgress takes buildResMu) to
	// keep a single, consistent lock order and never hold both mutexes at once.
	if emptied {
		forgetBuildProgress(templateID)
	}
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

// ── DEFENSIBLE-PROGRESS sampler (Phase-5 redesign, 2026-07-23) ───────────────
//
// The whole point of the redesign: NEVER equate a bare log-goroutine heartbeat
// with build progress. A healthy log streamer can heartbeat forever while the
// build's CHILD is wedged (stuck in an uninterruptible syscall, a hung network
// fetch). So the outer supervisor, on each silence heartbeat, MEASURES whether
// the build's process tree actually consumed CPU or did IO since the last look —
// work a wedged child cannot fake. If it did, the heartbeat is tagged as PROGRESS
// (advances build_last_output_at on the CP); if not (and not paused-for-boot),
// it's LIVENESS-only (advances build_last_heartbeat_at only), and a sustained run
// of those is what lets the CP stall-detector fire on a genuinely wedged build.
//
// Linux-only shape (/proc). On a non-Linux dev box the reads return ok=false and
// buildMadeProgress fails OPEN (never fabricates a stall from a measurement gap).
type buildResSample struct {
	cpuJiffies uint64 // Σ utime+stime across the tree (/proc/<pid>/stat)
	ioBytes    uint64 // Σ read_bytes+write_bytes across the tree (/proc/<pid>/io)
	ok         bool   // false if nothing could be sampled
}

var (
	buildResMu       sync.Mutex
	buildResBaseline = map[string]buildResSample{}
)

// readCPUJiffies returns utime+stime (stat fields 14+15) for a pid. After the
// last ')' the tokens start at field 3 (state), so utime is index 11, stime 12.
func readCPUJiffies(pid int) (uint64, bool) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return 0, false
	}
	s := string(b)
	rp := strings.LastIndexByte(s, ')')
	if rp < 0 || rp+2 >= len(s) {
		return 0, false
	}
	fields := strings.Fields(s[rp+2:])
	if len(fields) < 13 {
		return 0, false
	}
	utime, e1 := strconv.ParseUint(fields[11], 10, 64)
	stime, e2 := strconv.ParseUint(fields[12], 10, 64)
	if e1 != nil || e2 != nil {
		return 0, false
	}
	return utime + stime, true
}

// readIOBytes returns read_bytes+write_bytes from /proc/<pid>/io (root-readable).
func readIOBytes(pid int) (uint64, bool) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/io", pid))
	if err != nil {
		return 0, false
	}
	var total uint64
	var found bool
	for _, line := range strings.Split(string(b), "\n") {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue
		}
		if f[0] == "read_bytes:" || f[0] == "write_bytes:" {
			if v, err := strconv.ParseUint(f[1], 10, 64); err == nil {
				total += v
				found = true
			}
		}
	}
	return total, found
}

// sampleBuildTreeResources sums CPU jiffies + IO bytes over every live pid in
// every process group registered for templateID.
// The log streamer MUST NOT be freezable by anything it calls.
//
// 2026-08-07, twice: a build was picked at 15:03:23, its podman build logged at
// 15:03:24, and then that build went completely silent while the SAME agent
// happily serviced backups and warm_chunks throughout. Both
// build_last_output_at and build_last_heartbeat_at froze at 15:03:40 — the
// heartbeat, whose entire job (Phase-5 redesign) is to keep firing while a
// build is quiet, stopped too. Twenty minutes later the CP's stall-detector
// terminalized it and raised a production Error, and the cancel found
// `killed=0 pgroup(s)` — the build process had already exited long before.
// The tenant waited twenty minutes to be told about a failure that happened in
// about fifteen seconds.
//
// Everything downstream of the sink is already bounded (postJSONTimeout is 5s).
// What is NOT bounded is reading /proc: sampleBuildTreeResources walks the
// build's process tree and reads /proc/<pid>/stat and /proc/<pid>/io for every
// descendant. A task wedged in uninterruptible sleep (D state) — precisely what
// a broken chroot mount produces, and that build died with repeated
// `chroot: failed to run command '/bin/sh'` — can make those reads block
// indefinitely inside the kernel. One D-state pid is then enough to freeze the
// streamer goroutine, and with it the whole build.
//
// So the sampling runs with a hard ceiling. On timeout we return ok=false,
// which buildMadeProgress already treats as "assume progress" — failing OPEN,
// exactly as it does for an unsamplable tree. A slow sample can now cost at
// most one tick of staleness; it can never cost the build.
const buildResSampleTimeout = 2 * time.Second

func sampleBuildTreeResourcesBounded(templateID string) buildResSample {
	type res struct{ s buildResSample }
	ch := make(chan res, 1) // buffered: the goroutine must never block on send if we have already given up
	go func() { ch <- res{sampleBuildTreeResources(templateID)} }()
	select {
	case r := <-ch:
		return r.s
	case <-time.After(buildResSampleTimeout):
		// The orphaned goroutine stays blocked in the kernel until the D-state
		// task is reaped. That is acceptable and bounded in practice — one per
		// wedged build, not one per tick, because the build itself ends. What
		// matters is that the STREAMER is free.
		log.Printf("[host-agent] build %s: /proc resource sample exceeded %s (D-state task?) — assuming progress",
			templateID, buildResSampleTimeout)
		return buildResSample{} // ok=false → buildMadeProgress fails open
	}
}

func sampleBuildTreeResources(templateID string) buildResSample {
	buildPGMu.Lock()
	roots := make([]int, 0, len(buildTplPGs[templateID]))
	for pgid := range buildTplPGs[templateID] {
		roots = append(roots, pgid)
	}
	buildPGMu.Unlock()
	var s buildResSample
	seen := map[int]bool{}
	for _, root := range roots {
		for _, pid := range descendantPIDs(root) {
			if seen[pid] {
				continue
			}
			seen[pid] = true
			if cpu, ok := readCPUJiffies(pid); ok {
				s.cpuJiffies += cpu
				s.ok = true
			}
			if io, ok := readIOBytes(pid); ok {
				s.ioBytes += io
				s.ok = true
			}
		}
	}
	return s
}

// buildMadeProgress reports whether the build's process tree consumed measurable
// CPU or IO since the last call for this templateID. First call establishes a
// baseline (returns true — a just-started build has not had a chance to wedge and
// we must not report a stall we cannot yet measure). Unsamplable (no pids / non-
// Linux) → true: fail OPEN, never fabricate a stall from a measurement gap. A
// wedged child (0 cpu, 0 io between samples) is the ONLY case that returns false.
func buildMadeProgress(templateID string) bool {
	cur := sampleBuildTreeResourcesBounded(templateID)
	if !cur.ok {
		return true
	}
	buildResMu.Lock()
	prev, had := buildResBaseline[templateID]
	buildResBaseline[templateID] = cur
	buildResMu.Unlock()
	if !had {
		return true
	}
	// CPU jiffies of the long-lived build leader are monotonic; a transient child
	// exiting can make the tree SUM dip, but over the heartbeat cadence a busy
	// build always shows a positive delta on at least some ticks — enough to keep
	// build_last_output_at fresh. Any positive delta in either dimension = progress.
	return cur.cpuJiffies > prev.cpuJiffies || cur.ioBytes > prev.ioBytes
}

// forgetBuildProgress drops a finished template's resource baseline so the map
// can't grow unbounded across builds.
func forgetBuildProgress(templateID string) {
	if templateID == "" {
		return
	}
	buildResMu.Lock()
	delete(buildResBaseline, templateID)
	buildResMu.Unlock()
}

// buildPaused reports whether ANY currently-registered process group for
// templateID is SIGSTOPped right now (frozen for a co-resident guest boot —
// see buildPause/runBuildPauseWatcher above). Purely cosmetic/observability:
// it tags heartbeat + log POSTs with an accurate "paused-for-boot" phase
// (buildLogSink, templates.go) instead of leaving the admin panel showing a
// stale "Installing pip packages" while the build is actually frozen solid.
// It NEVER gates the heartbeat itself (see buildHeartbeatInterval below) —
// that fires unconditionally on silence, paused or not, which is exactly
// what keeps a legitimately-paused build from ever looking stale to the CP.
// Unknown/finished template → false.
func buildPaused(templateID string) bool {
	if templateID == "" {
		return false
	}
	buildPGMu.Lock()
	defer buildPGMu.Unlock()
	for pgid := range buildTplPGs[templateID] {
		if bp := buildPGs[pgid]; bp != nil && bp.stopped {
			return true
		}
	}
	return false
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

// buildLogPollInterval is how often the log streamer (runLowPrioBuildTemplate)
// checks the build's output buffer for newly-flushable lines. 1.5s keeps the
// admin panel feeling live without hammering the CP. A `var`, not a `const`,
// purely so tests can shrink it and run in milliseconds instead of real
// seconds (see buildio_heartbeat_test.go) — never overridden outside tests.
var buildLogPollInterval = 1500 * time.Millisecond

// buildHeartbeatInterval bounds how long the log streamer can go without
// POSTing to /build-logs even when the build produces NO new output — INCLUDING
// the entire duration of a SIGSTOP pause for a co-resident guest boot (buildPause /
// runBuildPauseWatcher above), which can legitimately run minutes with zero
// progress by design.
//
// WHY THIS EXISTS (2026-07-23): build_last_output_at (schema.ts) is written on
// every /build-logs POST, but before this change the streamer only POSTed when
// it had a new whole line to ship — total silence (a long quiet apt/pip step,
// or a boot-pause) meant NO post at all, so build_last_output_at went just as
// stale for a legitimately-alive-but-quiet build as for a truly wedged one. The
// CP reconciler's stall-detector (reconciler.ts reconcileStalledTemplateBuilds,
// PT_BUILD_STALL_TIMEOUT_MS, default 10 min) reads that timestamp to fail a
// template stuck 'building' whose host is otherwise live — without a
// heartbeat during quiet/paused stretches, it would false-kill a build that is
// doing nothing wrong. 30s here is a >>20x safety margin under that 10-min
// default: even several missed/slow POSTs (best-effort, 5s timeout, errors
// swallowed — see buildLogSink) can't make a healthy build look stale.
//
// A `var` for the same test-speed reason as buildLogPollInterval.
var buildHeartbeatInterval = 30 * time.Second

// buildGate bounds how many template builds run concurrently on this host. Builds
// are the disk-I/O-heaviest thing the host does (mkfs.ext4 -d writes the entire
// 6-20 GB rootfs, tar extracts the whole tree). Even ioniced to idle, two builds
// still contend with EACH OTHER; a burst of them pushes aggregate disk latency up
// enough that a co-resident guest boot's own I/O (best-effort, so it wins vs. the
// idle builds, but still shares the queue's total throughput ceiling) can stretch.
// Capping concurrency keeps the storm from forming.
//
// WIDTH, re-derived 2026-10-18. It was a flat 2 on every host, from a 40-vCPU
// lane box to a 48-CPU / 377 GiB prod host, and 2 was the whole of the giga L10
// result: 8 concurrent builds on one lane host ran 2 at a time in four waves of
// ~8 s (slot waits 0.9 / 8.5 / 16.4 / 24.3 s) while each build's own work stayed
// at its solo 10 s and the host idled at ~30% CPU. Builds were not contending for
// anything; they were waiting for a number.
//
// So the width is now the host's: one slot per buildCPUsPerSlot online CPUs and
// per buildRAMMiBPerSlot of RAM, never below buildSlotFloor (the old 2, which
// every host keeps) and never above buildSlotCeiling. Lane / twin / small dev
// hosts (8 CPUs) stay at 2; a 16-CPU host gets 4; a prod general host gets 8.
//
//   - CPU. A build's heavy phases (tar, mkfs.ext4 -d, layer commit, most RUN
//     steps) are one or two cores each. At one slot per 4 CPUs a host whose
//     every slot is busy still has half or more of its CPUs for its VMs, and
//     pt-builds.slice (CPUWeight=50, CPUQuota=2400%) still makes builds yield
//     to pt-vms.slice wherever that slice is installed.
//   - RAM. A heavy npm / pip step peaks at a few GiB and the build tree has no
//     memory cap of its own, so 8 GiB per slot.
//   - Disk. The guard that matters is free space, and it is dynamic: while the
//     data disk or the podman store is below buildCacheEvictPct free, every
//     build also takes a buildSlotFloor-wide slot, so the host drops back to the
//     old width until space returns (buildDiskTight).
//   - Boots. Unchanged and still load-bearing: every build process group is
//     SIGSTOPped while a guest boots (runBuildPauseWatcher), however many run.
//   - NIC. Covered by the storm budget below; a build's chunk upload runs after
//     its slot is released and takes the host-wide CAS PUT budget instead.
//
// Builds that exceed the width queue on this channel in arrival order. They are
// async (own goroutine), so nothing user-facing blocks.
//
// Buffered channel as a counting semaphore: acquire = send, release = receive.
var buildGate = make(chan struct{}, buildSlotsFor(hostOnlineCPUs(), hostRAMMiB()))

const (
	buildSlotFloor     = 2 // every host, and every host under disk pressure
	buildSlotCeiling   = 8 // the storm budget's build term
	buildCPUsPerSlot   = 4
	buildRAMMiBPerSlot = 8 * 1024
)

// buildSlotsFor is the build width of a host with cpus online CPUs and ramMiB
// of RAM. An unreadable value (0) can only push it down to the floor.
func buildSlotsFor(cpus, ramMiB int) int {
	n := cpus / buildCPUsPerSlot
	if r := ramMiB / buildRAMMiBPerSlot; r < n {
		n = r
	}
	if n < buildSlotFloor {
		n = buildSlotFloor
	}
	if n > buildSlotCeiling {
		n = buildSlotCeiling
	}
	return n
}

// hostOnlineCPUs is the host's logical CPUs as /proc/cpuinfo lists them, before
// the overcommit hostVCPUTotal applies (prod: 48, reported as cpu_total 240).
// Off Linux, the Go runtime's view.
func hostOnlineCPUs() int {
	b, _ := os.ReadFile("/proc/cpuinfo")
	if n := strings.Count(string(b), "processor\t:"); n > 0 {
		return n
	}
	return runtime.NumCPU()
}

// hostRAMMiB is MemTotal from /proc/meminfo, 0 when it cannot be read.
func hostRAMMiB() int {
	b, _ := os.ReadFile("/proc/meminfo")
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "MemTotal:") {
			var kb int
			fmt.Sscanf(line, "MemTotal: %d kB", &kb)
			return kb / 1024
		}
	}
	return 0
}

// buildTightGate is the old width, taken IN ADDITION to buildGate by every build
// that starts while buildDiskTight. Taken first, so a build waiting here holds
// no buildGate slot and does not keep the image prune (gc_build.go, which needs
// every buildGate slot) from reclaiming space.
var buildTightGate = make(chan struct{}, buildSlotFloor)

// buildDiskTight reports whether the build store is short enough of space that
// builds should run at the floor width. Every build writes the podman store
// (layers), the build scratch and the template dir; the last two live on the
// data root, the store usually does too but not always (gc_build.go,
// layerCacheFreePct). An unreadable filesystem is not evidence of pressure.
// A var so tests can force either answer.
var buildDiskTight = func() bool {
	for _, pct := range []int64{dataDiskFreePct(), buildStoreFreePct()} {
		if pct >= 0 && pct < buildCacheEvictPct {
			return true
		}
	}
	return false
}

// buildGraphRoot is podman's image store, resolved once: `podman info` is an
// exec, and the store does not move while the agent runs.
var buildGraphRoot = sync.OnceValue(podmanGraphRoot)

func buildStoreFreePct() int64 {
	if root := buildGraphRoot(); root != "" {
		return freePctOf(root)
	}
	return -1
}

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
//
// The moment it returns is when templateID's build starts doing work: it is
// recorded for buildActiveMs, so the build is billed from here and not for the
// time it spent queued behind other builds or held off by a booting guest.
//
// It returns the release for exactly the slots it took: defer it.
func acquireBuildSlot(templateID string) (release func()) {
	tight := buildDiskTight()
	if tight {
		buildTightGate <- struct{}{}
	}
	buildGate <- struct{}{}
	deadline := time.Now().Add(20 * time.Second)
	for guestBooting() && time.Now().Before(deadline) {
		time.Sleep(200 * time.Millisecond)
	}
	buildSlotAt.Store(templateID, time.Now())
	return func() {
		<-buildGate
		if tight {
			<-buildTightGate
		}
	}
}

// buildSlotAt maps a template id to when its build last acquired a slot.
var buildSlotAt sync.Map

// stampBuildActive adds buildActiveMs to a build command's result: how long the
// build ran from acquiring its slot (acquireBuildSlot) to now, the result being
// ready (boot test and chunk upload included). The control plane bills that
// instead of the time since the command was picked up, which also counts the
// wait for a slot. 0 when the build never got a slot.
func stampBuildActive(result any, templateID string) {
	m, ok := result.(map[string]any)
	if !ok {
		return
	}
	var ms int64
	if at, ok := buildSlotAt.LoadAndDelete(templateID); ok {
		ms = time.Since(at.(time.Time)).Milliseconds()
	}
	m["buildActiveMs"] = ms
}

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
// Cap = 4 (shared across archive AND backup, since both hit the same disk+NIC).
// Excess ops queue on the channel — each runs in its own command goroutine
// (handle()), so nothing user-facing blocks; the capture just completes later.
//
// It was 2 until 2026-09-24, and 2 had stopped covering demand. Every running
// sandbox is backed up hourly, so a host needs one backup per running sandbox
// per hour. Measured on prod that evening (host_commands, 90 min):
//
//	host   running   achieved/h   backup p50   p90
//	.121      60        22.7        4.1 min   5.1 min
//	.124      58        22.7
//	.125      49        26.0
//	.126      60        24.7
//
// 2 slots x ~4 min is ~29/h at best against 49-60/h of demand, so copies aged
// to the 6 h backup_stale line on every busy host (12 sandboxes at once). The
// 4 minutes are not NIC: ~2 GB in 4 min is ~8 MB/s. They are `zstd -T2` plus
// the verify pass, both at nice 19 on hosts idling at 35-55% of 240 vCPU, so a
// wider gate buys throughput instead of contention. The NIC bound below still
// holds at 8, far under the ~21 that stormed, and each backup's reflink still
// waits on reflinkGate, which this does not widen.
var archiveGate = make(chan struct{}, 4)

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
// byte-movers is now archiveGate(4) + heavyOpsGate(2) + buildGate(8) = 14, far
// under the ~21 that stormed (buildGate's term is its ceiling, buildSlotCeiling;
// most hosts run fewer). Excess ops queue on the channel — each runs in its
// own command goroutine (handle()), so nothing user-facing blocks.
// PRIORITY, added 2026-08-09. The comment above ends "nothing user-facing
// blocks", and that was simply false: sandbox.create's materialize takes a slot
// from the SAME two as sandbox.warm_chunks, and a warm is a full 24 GiB-class
// snap download that runs for MINUTES. Measured on prod node-1 over 16 h:
//
//	creates with no warm overlapping   n=55  p50  12.1 s
//	creates with a warm overlapping    n=10  p50 248.7 s   (max 900 s)
//
// A 20x median regression on 15% of creates, and it is the dominant source of
// [alert:stuck_provisioning]. On 2026-08-09 17:04 a warm held a slot for 20 min
// while two creates queued behind it; the second finished one second after the
// warm released. Nobody was waiting on that warm. Two people were waiting on
// those creates.
//
// Two rules, both needed:
//
//  1. BACKGROUND WORK MAY NEVER HOLD EVERY SLOT (bgCap < cap). With cap=2 and
//     bgCap=1 a foreground op always finds a slot free, so its wait is bounded
//     by scheduling, not by however long a 24 GiB download takes.
//  2. A WAITING FOREGROUND OP BLOCKS NEW BACKGROUND ACQUISITIONS. Without this,
//     a steady drip of warms keeps re-taking the background slot and a create
//     that arrives during a burst still queues behind an arbitrary number.
//
// Deliberately NOT preemption: a warm holding a slot keeps it to completion.
// Killing an in-flight multi-GB transfer to free a slot wastes the bytes already
// moved and re-runs the whole thing later, which is worse for the disk this is
// protecting. Rule 1 is what makes preemption unnecessary.
//
// Total NIC byte-movers is archiveGate(4) + heavyOpsGate(2) + buildGate(8) = 14
// (archiveGate widened 2026-09-24; buildGate derived from the host since
// 2026-10-18, 8 being its ceiling), so the 2026-07-21 storm bound still holds. A
// build's NIC traffic inside its slot is the base-image pull; its chunk upload
// runs after the slot is released, under the host-wide CAS PUT budget.
//
// THAT SENTENCE IS A NIC BUDGET AND IT IS ONLY A NIC BUDGET. It was read on
// 2026-08-13 as if it were the host's whole I/O budget, and read that way it
// hides the defect fixed on 2026-08-14: these three gates say nothing about the
// XFS metadata that ten `cp --reflink` sites mutate. The disk has its own,
// separate budget now — reflinkGate(2), stated and machine-checked beside this
// one at the bottom of this file. Two budgets, two sentences, neither implying
// the other.
//
// RULE 3, ARRIVAL ORDER (2026-08-14). Rules 1 and 2 bound how MANY may hold a
// slot. Neither bounds how long ONE waiter waits, and that turned out to be the
// whole tail. The gate was sync.Cond + Broadcast: every release woke every
// waiter, all of them re-tested their own predicate, and the winner was whoever
// the scheduler happened to run first. A waiter can therefore be passed over by
// an unbounded number of LATER arrivals. On prod ams-3, 2026-08-14 03:00-03:22,
// one sandbox.create's clone waited 21 minutes inside a gate that was running
// its full width the entire time, and the staging clones on the background side
// recorded queue waits of 1,130,260 / 1,254,295 / 1,379,269 ms in the 24 h to
// 12:00 (n=161) — 23 minutes on a gate whose service time is p50 42 s.
//
// So waiters now queue per class in ARRIVAL ORDER and release hands the freed
// slot DIRECTLY to the head of the queue, already counted. There is no re-test
// and no herd: a waiter cannot be passed over, so its wait is (waiters ahead of
// it) x (service time) and nothing else. That is the only thing that makes the
// tail a number instead of a hope.
type heavyGate struct {
	mu      sync.Mutex
	cap     int // total concurrent heavy ops
	bgCap   int // of those, how many background may hold. MUST be < cap.
	inUse   int
	bgInUse int
	fgQ     []chan struct{} // foreground waiters, oldest first
	bgQ     []chan struct{} // background waiters, oldest first
}

func newHeavyGate(capacity, bgCapacity int) *heavyGate {
	return &heavyGate{cap: capacity, bgCap: bgCapacity}
}

// free reports whether this class may take a slot RIGHT NOW, ignoring queue
// order. Rule 1 is `bgInUse < bgCap`; rule 2 is `len(fgQ) == 0`.
func (g *heavyGate) free(background bool) bool {
	if g.inUse >= g.cap {
		return false
	}
	if !background {
		return true
	}
	return g.bgInUse < g.bgCap && len(g.fgQ) == 0
}

func (g *heavyGate) take(background bool) {
	g.inUse++
	if background {
		g.bgInUse++
	}
}

func (g *heavyGate) acquire(background bool) { g.acquireWithin(background, 0) }

// acquireWithin takes a slot, waiting at most maxWait for it; maxWait <= 0 waits
// for ever, which is what every caller but the reflink gate wants. Returns false
// ONLY on expiry, and then no slot is held and the caller must not release.
//
// The queue jump on the fast path is guarded by `len(*q) == 0`: an arriving op
// may not overtake one that is already waiting, or rule 3 buys nothing.
func (g *heavyGate) acquireWithin(background bool, maxWait time.Duration) bool {
	g.mu.Lock()
	q := &g.fgQ
	if background {
		q = &g.bgQ
	}
	if len(*q) == 0 && g.free(background) {
		g.take(background)
		g.mu.Unlock()
		return true
	}
	ch := make(chan struct{})
	*q = append(*q, ch)
	g.mu.Unlock()

	if maxWait <= 0 {
		<-ch
		return true
	}
	t := time.NewTimer(maxWait)
	defer t.Stop()
	select {
	case <-ch:
		return true
	case <-t.C:
		g.mu.Lock()
		for i, w := range *q {
			if w == ch {
				*q = append((*q)[:i], (*q)[i+1:]...)
				// Leaving the foreground queue can unblock background work
				// that rule 2 was holding off.
				g.handOff()
				g.mu.Unlock()
				return false
			}
		}
		// Not queued any more: handOff took the slot for us while this timer
		// was firing. It is counted against us — take it, or it leaks for the
		// lifetime of the agent.
		g.mu.Unlock()
		<-ch
		return true
	}
}

func (g *heavyGate) release(background bool) {
	g.mu.Lock()
	g.inUse--
	if background {
		g.bgInUse--
	}
	g.handOff()
	g.mu.Unlock()
}

// handOff gives free capacity to the oldest waiters that may have it, counting
// each slot here so the woken waiter never competes for it again. Foreground
// first: rule 2 says a waiting foreground blocks background, so the bg loop
// cannot run while fgQ is non-empty (free(true) tests exactly that). Caller
// holds g.mu.
func (g *heavyGate) handOff() {
	for len(g.fgQ) > 0 && g.free(false) {
		ch := g.fgQ[0]
		g.fgQ = g.fgQ[1:]
		g.take(false)
		close(ch)
	}
	for len(g.bgQ) > 0 && g.free(true) {
		ch := g.bgQ[0]
		g.bgQ = g.bgQ[1:]
		g.take(true)
		close(ch)
	}
}

/** Test-only snapshot of gate occupancy. */
func (g *heavyGate) stats() (inUse, bgInUse, fgWaiting int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.inUse, g.bgInUse, len(g.fgQ)
}

var heavyOpsGate = newHeavyGate(2, 1)

func acquireHeavyOp() { heavyOpsGate.acquire(false) }
func releaseHeavyOp() { heavyOpsGate.release(false) }

// heavyOp runs f under the heavy-ops gate as FOREGROUND — a user is waiting.
// Scoped tightly to the byte-moving call (not the whole command) so create/start
// don't serialize their post-fetch boot. defer-releases so a panic in f cannot
// leak the slot.
//
// Foreground is the DEFAULT on purpose: a new call site that forgets to classify
// itself gets today's behaviour, never a worse one. Only work with no user
// attached should opt into heavyOpBackground.
func heavyOp(f func() error) error {
	heavyOpsGate.acquire(false)
	defer heavyOpsGate.release(false)
	return f()
}

// heavyOpBackground runs f under the heavy-ops gate as BACKGROUND — no user is
// waiting on it, so it must yield to anything that is. For warm_chunks, prewarm
// materialize, chunkify and patch.
func heavyOpBackground(f func() error) error {
	heavyOpsGate.acquire(true)
	defer heavyOpsGate.release(true)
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
//	    (vs pt-vms.slice's CPUWeight=10000), so a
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
	buf := &syncBuffer{cap: buildOutputRingBytes}
	cmd.Stdout = buf
	cmd.Stderr = buf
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
			t := time.NewTicker(buildLogPollInterval)
			defer t.Stop()
			// Owns the cursor + the cross-chunk redaction carry; its only shared
			// state (buf) is mutex-guarded, so this goroutine races nothing. flush
			// trims to whole lines (terminal=false) or drains everything incl. the
			// carry (terminal=true), shipping REDACTED output so a secret can never
			// be split across two sink calls (see redactCarry).
			ls := &logStreamer{buf: buf, sink: sink}
			// HEARTBEAT (2026-07-23, closes the I2 stall-detection gap). A build can
			// legitimately go quiet for a long stretch — a slow apt/pip step, or
			// SIGSTOP-paused entirely for a co-resident guest boot (buildPause /
			// runBuildPauseWatcher above) — during which flush() above never ships
			// anything. Without a heartbeat, build_last_output_at (schema.ts) goes
			// stale exactly the same way it would for a truly wedged build, and the
			// CP reconciler's stall-detector (reconcileStalledTemplateBuilds,
			// reconciler.ts) can't tell the two apart. So: if buildHeartbeatInterval
			// elapses with nothing shipped, POST anyway with a nil/empty chunk —
			// sink (buildLogSink) must NOT treat that as a no-op the way a skipped
			// tick would. This fires REGARDLESS of pause state: the goroutine here
			// lives in the host-agent's OWN process, never the build's process
			// group, so SIGSTOP(-pgid) (which only ever targets that group) can
			// never freeze it — a paused build keeps heartbeating throughout its
			// freeze, which is exactly what keeps the CP's stall-detector from
			// ever false-killing it.
			lastBeat := time.Now()
			for {
				select {
				case <-done:
					ls.flush(true) // terminal: ship the remainder + drain the carry
					return
				case <-t.C:
					if ls.flush(false) {
						lastBeat = time.Now()
						continue
					}
					if time.Since(lastBeat) >= buildHeartbeatInterval {
						sink(nil)
						lastBeat = time.Now()
					}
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

// firstNewline returns the index of the first '\n' in b, or -1 if there is none.
// Used by the log streamer to RESYNC to a line boundary after a ring drop-gap so
// it never redacts (and ships) from a mid-secret point.
func firstNewline(b []byte) int {
	for i := 0; i < len(b); i++ {
		if b[i] == '\n' {
			return i
		}
	}
	return -1
}

// redactCarry keeps build-log redaction correct ACROSS chunk boundaries.
//
// WHY (best-effort log hygiene): build output is redacted (redactSecrets,
// templates.go) before it's shipped, but redaction runs per shipped chunk. The
// normal streamer path cuts only on '\n' and no redactionPatterns match spans a
// newline, so a whole-line chunk is self-contained. But the two MID-LINE cut
// paths — force-shipping a >=maxIncompleteLine unbroken line, and resuming after
// the ring dropped front bytes — can slice a credential in half: neither half
// matches its pattern, so the raw fragment (e.g. a private-registry auth string
// podman echoed) ships in the clear. redactCarry closes that: it withholds a
// bounded tail (redactCarryBytes) of already-processed output, redacts
// (carry+new) as ONE string so a straddling secret is matched whole, and emits
// everything EXCEPT the withheld tail — so no secret is ever split across two
// sink calls, and nothing is double-emitted.
//
// NOT safe for concurrent use: it is driven only by the single streamer goroutine
// (logStreamer.flush). This is a best-effort layer; the authoritative credential
// control is API-side.
type redactCarry struct {
	carry []byte // raw bytes withheld from the previous emit (bounded, see push)
}

// reset drops the withheld tail. Called on a ring drop-gap, where the carry is no
// longer contiguous with the resumed (post-gap) data.
func (rc *redactCarry) reset() { rc.carry = nil }

// push feeds newly-produced RAW output and returns the REDACTED bytes that are
// safe to ship now (nil when everything is being withheld for more context).
//
// holdTail=false is a SAFE cut — a whole-line chunk ending on '\n', or the
// terminal drain — where nothing can be split (no redactionPatterns match crosses
// a newline), so it emits everything (carry+new) redacted and clears the carry.
// holdTail=true is a MID-LINE force-ship cut, where a secret may continue into the
// NEXT chunk: it withholds a bounded tail so the secret can be redacted whole once
// its rest arrives.
func (rc *redactCarry) push(raw []byte, holdTail bool) []byte {
	if len(rc.carry) == 0 && len(raw) == 0 {
		return nil
	}
	combined := make([]byte, 0, len(rc.carry)+len(raw))
	combined = append(combined, rc.carry...)
	combined = append(combined, raw...)

	if !holdTail {
		rc.carry = nil
		if len(combined) == 0 {
			return nil
		}
		return []byte(redactSecrets(string(combined)))
	}
	// Mid-line cut: not enough yet to safely emit anything — withhold it all
	// (bounded by redactCarryBytes) and wait for more output.
	if len(combined) <= redactCarryBytes {
		rc.carry = combined
		return nil
	}

	// Redact (carry+new) as a unit; withhold the last redactCarryBytes RAW bytes so
	// a secret starting near the tail (whose rest may be in the NEXT chunk) is never
	// split. Because no redactionPatterns match crosses the withhold boundary in the
	// common case, redact(combined) == redact(head) ++ redact(hold), i.e. the whole
	// redaction ends with redact(hold) — so the head-to-emit is exactly that suffix
	// removed.
	hold := append([]byte(nil), combined[len(combined)-redactCarryBytes:]...)
	red := redactSecrets(string(combined))
	redHold := redactSecrets(string(hold))
	if strings.HasSuffix(red, redHold) {
		emit := red[:len(red)-len(redHold)]
		rc.carry = hold
		if len(emit) == 0 {
			return nil
		}
		return []byte(emit)
	}

	// A match longer than the withhold window straddles the boundary (adversarial /
	// pathological — a real secret is far shorter than redactCarryBytes). Keep
	// buffering for more context while it stays small…
	if len(combined) < maxIncompleteLine {
		rc.carry = combined
		return nil
	}
	// …but bound memory: once it grows past the force-ship cap, ship the redacted
	// head anyway (best-effort; a match this long may split — the primary
	// credential control is API-side) and keep only the bounded tail.
	head := combined[:len(combined)-redactCarryBytes]
	rc.carry = hold
	return []byte(redactSecrets(string(head)))
}

// logStreamer drives the incremental build-log stream: it reads newly-produced
// bytes from the bounded ring buffer, cuts them on line boundaries (force-shipping
// an over-long unbroken line), and ships them REDACTED through redactCarry so a
// secret can never be split across chunks. Owned entirely by the single streamer
// goroutine in runLowPrioBuildTemplate; the only shared state (buf) is mutex-
// guarded, so there is no data race.
type logStreamer struct {
	buf  *syncBuffer
	sink func([]byte)
	sent int         // absolute offset up to which buffer bytes have been CONSUMED
	rc   redactCarry // redaction carry across chunk cuts
}

// flush ships buffered output past `sent`. terminal=false trims to the last
// newline (keeping a partial trailing line for next time, or force-shipping an
// over-long unbroken line); terminal=true drains everything including the
// redaction carry (no more writes can arrive). Returns whether it shipped
// anything, so the caller can drive the heartbeat clock off real activity.
func (ls *logStreamer) flush(terminal bool) bool {
	chunk, n := ls.buf.snapshotFrom(ls.sent)
	if len(chunk) == 0 {
		ls.sent = n // nothing new (or all dropped) — keep the cursor coherent
		if terminal {
			if out := ls.rc.push(nil, false); len(out) > 0 { // drain the withheld tail
				ls.sink(out)
				return true
			}
		}
		return false
	}
	startAbs := n - len(chunk) // absolute offset of chunk[0]

	// DROP-GAP: the ring dropped bytes between our cursor and here (a flood
	// overflowed the buffer), so this chunk starts MID-LINE and the withheld carry
	// is no longer contiguous with it. Redacting from a mid-secret point could ship
	// a partial credential (its prefix was dropped → the retained tail matches no
	// pattern). Drop the stale carry and RESYNC to the next line boundary
	// (redactionPatterns never span a newline), discarding the partial leading line.
	if startAbs > ls.sent {
		ls.rc.reset()
		ls.sent = startAbs
		if nl := firstNewline(chunk); nl >= 0 {
			chunk = chunk[nl+1:]
			startAbs += nl + 1
			ls.sent = startAbs
		} else if !terminal && len(chunk) < maxIncompleteLine {
			return false // no line boundary yet in the retained tail — wait for one
		}
		if len(chunk) == 0 {
			return false
		}
	}

	ship := chunk
	holdTail := false // a whole-line or terminal cut is secret-safe — emit fully
	if !terminal {
		if nl := lastNewline(chunk); nl >= 0 {
			ship = chunk[:nl+1] // whole-line cut — no pattern crosses '\n'
		} else if len(chunk) >= maxIncompleteLine {
			ship = chunk    // over-long unbroken line — force-ship so it cannot pin the buffer
			holdTail = true // MID-LINE cut: withhold a carry so a secret isn't split
		} else {
			return false // no complete line yet — wait for more (cursor unchanged)
		}
	}
	ls.sent = startAbs + len(ship)
	if out := ls.rc.push(ship, holdTail); len(out) > 0 {
		ls.sink(out)
		return true
	}
	return false
}

// atomicBool is a tiny lock-free flag for the deadline monitor ↔ waiter handoff.
type atomicBool struct{ v int32 }

func (b *atomicBool) set()      { atomic.StoreInt32(&b.v, 1) }
func (b *atomicBool) get() bool { return atomic.LoadInt32(&b.v) == 1 }

// Build-output memory bounds (Phase-5 host-memory hardening, 2026-07-23).
//
//	buildOutputRingBytes — the in-memory build-output buffer keeps only the LAST
//	  this-many bytes. A tenant Dockerfile with unbounded stdout (`yes`, a runaway
//	  `pip -v`, an infinite loop echoing to the console) used to `append` forever
//	  into syncBuffer — one build could grow the ROOT host-agent's heap without
//	  limit and OOM it, taking down every co-resident tenant's guest. Streaming
//	  already ships output incrementally to the CP (which itself keeps only the
//	  last 32 KiB), so retaining a bounded tail here loses nothing operators see;
//	  the only casualty of an over-long build is the earliest bytes of the FINAL
//	  buildLogs blob, which is exactly the least useful part.
//	maxIncompleteLine — the streamer normally flushes only up to the last newline,
//	  buffering a partial trailing line until its newline arrives. A pathological
//	  single line with NO newline for megabytes would otherwise pin that partial
//	  forever; force-shipping once it crosses this cap bounds the incomplete-line
//	  buffer too (the CP re-caps at 32 KiB, so an over-long line is harmless).
//	redactCarryBytes — the streamer withholds this many trailing RAW bytes from
//	  each mid-line emit (the force-ship + drop-gap paths) so a redactionPatterns
//	  secret can NEVER be split across two sink calls and thereby ship a half of it
//	  in the clear (see redactCarry). Sized safely larger than any realistic
//	  redactionPatterns match so the whole secret is always redacted as a unit.
const (
	buildOutputRingBytes = 1 << 20  // 1 MiB retained tail
	maxIncompleteLine    = 64 << 10 // 64 KiB force-ship cap for an unbroken line
	redactCarryBytes     = 1 << 10  // 1 KiB redaction carry (must exceed any secret token)
)

// syncBuffer is a mutex-guarded, MEMORY-BOUNDED sink for a build's combined
// stdout/stderr. `cap` (>0) caps the retained tail; older bytes are dropped once
// the buffer would exceed it. `total` is the monotonic count of ALL bytes ever
// written, so the streamer's absolute cursor still works even after bytes are
// dropped off the front. cap==0 = unbounded (legacy behaviour, only used where a
// bound isn't wired).
type syncBuffer struct {
	mu    sync.Mutex
	buf   []byte // retained tail (≤ ~2*cap between compactions when cap>0)
	cap   int    // max retained bytes; 0 = unbounded
	total int    // total bytes ever written (monotonic; survives drops)
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	b.buf = append(b.buf, p...)
	b.total += len(p)
	// Compact lazily at 2*cap into a fresh cap-sized array so a runaway build
	// can't grow the heap: bounded to ~2*cap between compactions, and the fresh
	// allocation lets the old (larger) backing array be GC'd.
	if b.cap > 0 && len(b.buf) > 2*b.cap {
		tail := b.buf[len(b.buf)-b.cap:]
		nb := make([]byte, b.cap)
		copy(nb, tail)
		b.buf = nb
	}
	b.mu.Unlock()
	return len(p), nil
}
func (b *syncBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]byte, len(b.buf))
	copy(out, b.buf)
	return out
}

// snapshotFrom returns a COPY of the buffered bytes at absolute offset `off`
// onward, taken under the lock, so the log streamer can read the growing buffer
// concurrently with the exec copy goroutine's Write. Returns the copy AND the new
// absolute end offset (== total bytes ever written) so the caller advances its
// cursor precisely. If `off` points at bytes already DROPPED off the front (a
// runaway build overflowed the ring since the last read), the returned chunk
// starts at the oldest byte still retained — the gap is skipped (memory-safety
// over completeness; those bytes were already streamed to the CP). off past the
// end → empty copy, unchanged total.
func (b *syncBuffer) snapshotFrom(off int) ([]byte, int) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n := b.total
	if off >= n {
		return nil, n
	}
	bufStart := b.total - len(b.buf) // absolute offset of buf[0]
	from := off
	if from < bufStart {
		from = bufStart // caller's cursor points at dropped bytes — skip the gap
	}
	rel := from - bufStart
	out := make([]byte, len(b.buf)-rel)
	copy(out, b.buf[rel:])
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

// cloneGate bounds how many rootfs clones run concurrently on this host.
//
// Same counting-semaphore shape as buildGate, sized from measurement rather
// than analogy: see the comment at the clone site in main.go for the six-sandbox
// experiment that produced 1612 → 2971 → 4253 → 5218 ms as concurrency rose.
//
// A clone is ~1.6s solo where a build is minutes, so this cap is 4 rather than
// buildGate's 2 — tight enough that the pathological cases (22s next to a
// backup, 782s under a storm) cannot recur, loose enough that an ordinary burst
// of spawns is not serialised for no reason.
//
// PRIORITISED (bgCap 3 < cap 4) when the stop-snapshot staging clone arrived.
// It was a plain cap-4 channel while every taker was a user's spawn. It is not
// any more: pauseAndSave now takes a slot to reflink the rootfs it is about to
// upload (snapupload_stage.go), and stops fan out with NO per-cycle cap — the
// auto-stop sweep's UPDATE ... RETURNING (enforceIdleStop, apps/api/src/
// reconciler.ts) enqueues one stop per idle sandbox and then enqueues them all.
// Four big-box stops arriving together would hold every slot for tens of
// seconds each while a user's sandbox.create sat on a flat 180 s deadline.
//
// That is not a hypothetical: heavyOpsGate above was converted to this exact
// shape two days earlier because background warms were doing it — creates went
// from p50 12.1 s to p50 248.7 s (max 900 s) and became the dominant source of
// [alert:stuck_provisioning]. Rule 1 there is stated as an invariant, not a
// preference: BACKGROUND WORK MAY NEVER HOLD EVERY SLOT.
//
// WHICH SIDE PAYS, deliberately, and it is no longer the stop. The staging clone
// runs BEHIND sandbox.stop now (the stop acquires the fence and hands the clone
// to a background goroutine — pause.go), because paying for it inside the command
// took prod's stop p50 from 1,514 ms to 28,959 ms. So queueing here is not spent
// inside anybody's deadline by default: an idle-stop sweep's clones can sit in
// this queue for as long as the host needs and no command is waiting on them.
//
// THE ONE WAITER IS A START ON THE SAME SANDBOX. 'stopped' makes a /start legal
// while the clone is still QUEUED right here, and an unfenced start would boot the
// guest, leaving the clone to capture a post-restart disk the uploader pairs with
// pause-time RAM — the torn image, reached through the gate instead of through the
// upload. So the ordering is not left to a timing budget at all: loadAndResume and
// sandbox.resize_boot fence on the sandbox's staging lock (awaitSnapStaging,
// pause.go) and wait this queue out. What that costs is priced where it lands —
// apps/api/src/hostCommandPolicy.ts sizes sandbox.start per row from disk_gb, so a
// start that waits out a queued clone is not reaped as a crashed host-agent (which
// on the START path, unlike the stop path, ends in failed-start + sandbox.delete).
//
// Starving creates is a 20x median regression on every user sitting in front of
// a spawn. A queued stop clone makes at most that one sandbox's own next start
// wait, and only when one arrives mid-capture.
//
// AND THAT QUEUE HAS NEVER HAPPENED, so do not reach for priority here. Prod
// 2026-08-12, every `snap staged for upload` line on all three hosts since the
// #621 roll: `queued 0ms`, n=91, no exceptions. A start fenced behind a staging
// clone is waiting on the cp, not on this gate — and the cp is one core of
// in-kernel XFS btree work that no scheduling decision can shorten (measured in
// snapupload_stage.go). Promoting the staging clone to foreground would buy 0 ms
// and would put background stop work back in a position to hold every slot.
var cloneGate = newHeavyGate(4, 3)

// backupPauseGate serializes the reflink-and-integrity window of sandbox backups
// on this host.
//
// Sized from measurement, like cloneGate: one reflink of a 60 GiB rootfs costs
// ~6s in isolation, but four concurrent backups produced 28-51s pauses on prod
// 2026-08-11 — and unlike a clone, that time is a live customer VM frozen and
// answering nothing. Serial, because backups are hourly background maintenance
// whose queueing costs nobody anything.
//
// Covers reflink→offline fsck only. The tar+zstd+S3 upload that follows runs for
// minutes with the VM running and must NOT hold this slot.
var backupPauseGate = make(chan struct{}, 1)

// ── the aggregate reflink bound ──────────────────────────────────────────────
//
// EVERY gate above bounds a CLASS OF COMMAND. Nothing bounded the FILESYSTEM,
// and the filesystem is what collapses.
//
// Ten `cp --reflink` call sites issue whole-file clones against the one XFS on
// md127. Four of them were bounded — cloneGate(4) covers the spawn clone, the
// warm/restore fork clone and the stop-snap staging clone; backupPauseGate(1)
// covers the backup. The other six were bounded by NOTHING: sandbox.snapshot,
// both arms of sandbox.restore / sandbox.clone, the warm-template capture and
// the same-box sandbox.transfer copy all shell out to cp with no gate at all.
// So the host's aggregate was 4 + 1 + (however many restore/snapshot/transfer
// commands the CP happened to dispatch) — bounded per class, unbounded in total.
// The 2026-07-21 storm budget in heavyOpsGate above has the same shape of hole:
// it is a NIC budget, correct as far as it goes, and it says nothing about the
// disk metadata these ten sites all mutate.
//
// WIDTH IS NOT THROUGHPUT HERE, WHICH IS THE WHOLE POINT. Measured on prod
// ams-3 (kernel 6.8.0-88, XFS sunit=1024 swidth=2048 on md127) on 2026-08-14
// 12:2x UTC, by pushing a fixed backlog of 12 whole-file reflinks of the exact
// template the 03:00 burst cloned — 20 GiB, 20,427 extents — through a pool of
// width W, two rounds each:
//
//	W   wall to drain 12      clones/s      per-clone p50    per-clone max
//	1   38,135 / 39,392 ms    .314 / .304    3,253 / 3,279    3,309 / 3,292
//	2   39,281 / 44,959 ms    .305 / .266    6,552 / 6,568    6,568 / 12,087
//	3   83,444 / 41,036 ms    .143 / .292   10,824 / 9,862   51,383 / 11,423
//	4   39,243 / 71,848 ms    .305 / .167   13,090 / 13,146  13,125 / 45,631
//	6   44,192 / 39,764 ms    .271 / .301   19,828 / 19,793  24,348 / 19,970
//	8   39,963 / 41,681 ms    .300 / .287   19,903 / 19,858  26,686 / 28,433
//
// Throughput is FLAT at ~0.30 clones/s from W=1 to W=8 — the backlog takes the
// same 39-40 s to drain at every width — while per-clone latency rises exactly
// linearly with W. Eight concurrent clones of one source complete 3,471 /
// 6,994 / 10,516 / 13,873 / 17,347 / 20,812 / 24,279 / 26,795 ms in: an
// arithmetic progression whose step is one solo clone. The filesystem does
// about one 20 GiB / 20k-extent reflink per 3.3 s and no amount of concurrency
// changes that. Running the same test against DISTINCT source inodes gave .385
// / .389 / .384 clones/s at width 2 and .346 / .421 / .426 at width 3, so there
// is no cross-inode parallelism to buy either.
//
// Width therefore purchases nothing but queueing. cap = 2 is the SMALLEST value
// that still satisfies rule 1 (bgCap must be < cap, so a foreground reflink
// never waits on a background one), and rule 1 is what stops a create from
// queueing behind a stop-snap staging clone — measured on ams-3 over the 24 h to
// 2026-08-14 12:00 at p50 42,073 ms, p90 125,552 ms, max 490,358 ms of work per
// clone, n=161. A create must never wait on one of those, and now it cannot.
//
// This does NOT raise any per-class cap. cloneGate stays 4, backupPauseGate
// stays 1, heavyOpsGate stays 2, buildGate is 2-8 by host size (2026-10-18; builds
// do not reflink), and archiveGate (4 since
// 2026-09-24, for backup throughput) still sends its reflink step through here. Those still bound
// their class, still carry the fg/bg priority the class needs, and now funnel
// into one bound on the disk.
//
// THE BUDGET, as arithmetic, because prose does not compile (stormbudget_test.go
// exists because the NIC sentence above went stale twice):
//
//	reflinkGate(2), and nothing else: total concurrent reflinks = 2
//
// of which background may hold reflinkGate.bg(1). Machine-checked, along with
// the claim that no call site shells out to cp on its own, in reflinkgate_test.go.
//
// NOT COUNTED HERE, deliberately, and this is the exclusion to argue with first
// if the disk still stalls: the CAS materializer's per-chunk FICLONERANGE
// (internal/cas/clone_linux.go). Those are range clones inside one assembling
// file, thousands per template, and putting each through a host-wide FIFO would
// serialize a spawn behind 20,000 gate acquisitions. They are bounded instead by
// heavyOpsGate(2) around the materialize and by #635's host-wide chunk fan-out
// cap. If a future measurement shows chunk clones contending with whole-file
// ones, that is a real gap — but it is a different bound, not a bigger 2.
var reflinkGate = newHeavyGate(2, 1)

// reflinkMaxWait is where a reflink stops waiting and FAILS.
//
// A create that waits 21 minutes and then succeeds is worse for the customer
// than an error at 60 s that they can retry, because the customer's request was
// already gone: every slow create in the 03:00 burst left the HTTP layer at
// 60.5-61.2 s while the host worked on for up to 1,275 s. sandbox.create's
// visibility timeout is 2400 s (hostCommandPolicy.ts), so nothing else on the
// path was ever going to cut it short.
//
// 60 s is ~3.4x the worst legitimate foreground queue — cloneGate admits at most
// 4 foreground clones and the slowest solo reflink measured above is 4,384 ms,
// so a create can honestly be 4 deep at 4.4 s = 17.6 s — and 20x faster than the
// tail it replaces. It is a constant, not a knob: a host where this fires needs
// less work sent to it, not a bigger number.
const reflinkMaxWait = 60 * time.Second

// reflinkBgMaxWait is the same refusal for the BACKGROUND class, and it is a
// different number because it is derived from a different queue.
//
// The 60 s above is foreground arithmetic end to end — "cloneGate admits at most
// 4 foreground clones and the slowest solo reflink is 4,384 ms, so a create can
// honestly be 4 deep at 17.6 s". None of that describes background work, and
// until 2026-09-07 the constant was applied to it anyway.
//
// What background actually queues against: bgCap is 1, so every background
// reflink on this host serializes behind one slot — stop-snap staging clones,
// warm-capture, backup, transfer, and the backup fsck in template_patch.go, five
// callers deep. Measured on ams-3 over 24 h the WORK alone is p50 42,073 ms and
// p90 125,552 ms, and staging clones have been observed at 490 s. So a
// background reflink sitting behind ONE p90 predecessor blows a 60 s deadline
// with room to spare, on a host that is otherwise idle.
//
// It did, on prod 2026-09-07 10:45:41: a warm-capture was refused after 60 s
// with 1 of 2 slots in use and NOTHING queued in front of it. The disk was not
// busy; the deadline was a foreground number on a background path, and the
// template.snapshot it failed took a customer's paused sandbox down with it.
//
// 10 minutes = 4 x the measured p90, which covers a waiter behind every other
// background caller on the host. The ceiling is the command's own deadline:
// sandbox.create's visibility timeout is 2400 s (hostCommandPolicy.ts), so 600 s
// of queue plus even a 490 s clone still finishes inside the window that decides
// whether anyone is still listening. Foreground keeps its 60 s — a customer is
// waiting on that one, and its derivation is unchanged.
const reflinkBgMaxWait = 10 * time.Minute

// reflinkBusyErr builds the refusal, and it exists as a function because the
// message was WRONG and being wrong here costs an operator their first hour.
//
// The old text said one thing in every case: "it is saturated, not broken — this
// host is taking more clone work than one XFS can serve, so retry elsewhere."
// On 2026-09-07 that sentence went out over a host with a free slot and an empty
// foreground queue. Nothing was saturated and there was nowhere better to retry;
// the gate had refused a background op because background may hold only bgCap of
// cap slots, which is rule 1 working exactly as designed. An operator who
// believes the message drains a healthy host.
//
// So the two conditions get two messages, and the discriminator is whether the
// disk was actually full of work at the moment we gave up.
func reflinkBusyErr(what string, waited time.Duration, inUse, bgInUse, fgWaiting int) error {
	cause := "The data root is reflink-capable; it is saturated, not broken — this host is taking " +
		"more clone work than one XFS can serve, so retry elsewhere"
	if inUse < reflinkGate.cap {
		cause = fmt.Sprintf("At the moment of refusal a slot was FREE (%d of %d in use) and %d "+
			"foreground ops were queued for it. This is the background RESERVATION, not disk "+
			"saturation: background work may hold at most %d of the %d slots so a customer's create "+
			"never queues behind a staging clone, and every background reflink on this host shares "+
			"that reservation. Retrying elsewhere will not help — the queue is here, in front of one "+
			"slot, and the thing to look at is what else is holding it",
			inUse, reflinkGate.cap, fgWaiting, reflinkGate.bgCap, reflinkGate.cap)
	}
	return fmt.Errorf(
		"%w: %s waited %s for one of the host's %d reflink slots (%d in flight, %d background, "+
			"%d foreground queued). %s",
		errReflinkBusy, what, waited, reflinkGate.cap, inUse, bgInUse, fgWaiting, cause)
}

// reflinkSlowQueueMs is the contention diagnostic's threshold. Contention on
// this disk is only ever visible as QUEUE, and queue is only greppable if
// something prints it — the 62-735 s reflinks of 2026-08-11 were found by
// grepping exactly such a line. 30 s sits above the 17.6 s worst legitimate
// foreground queue and below reflinkMaxWait, so the log always fires before the
// refusal does and never fires on healthy work.
const reflinkSlowQueueMs = 30_000

// errReflinkBusy is what a caller gets at reflinkMaxWait. Named so call sites
// can tell "the disk is saturated" from "this filesystem cannot reflink", which
// are opposite diagnoses that used to read identically.
var errReflinkBusy = errors.New("host reflink capacity exhausted")

// runReflink issues ONE whole-file reflink under the host-wide bound. Every
// `cp --reflink` in this agent goes through here; a call site that shells out to
// cp itself is outside the aggregate and is how this recurs (guarded in
// reflinkgate_test.go).
//
// Returns the queue wait and the work SEPARATELY. They were conflated before
// and it cost a diagnosis: on 2026-08-14 one create's whole cp took 8,440 ms
// while three creates on the same host at the same moment reported 132,462 /
// 244,982 / 495,676 ms, which reads as a filesystem doing wildly variable work
// and is actually one number of work under wildly variable queue.
func runReflink(what string, background bool, argv ...string) (out []byte, queuedMs, workMs int64, err error) {
	return runReflinkAdmitted(what, background, nil, argv...)
}

// runReflinkAdmitted is runReflink with a hook fired once the host's reflink
// slot is HELD and immediately before the copy starts.
//
// The backup's filesystem freeze needs exactly that instant and no earlier. A
// freeze taken before the gate would spend its whole deadline queueing — under
// contention this host has recorded 200.8 s of queue on a single backup — and
// the guest would be blocked from writing for all of it, having gained nothing:
// the image is only at risk during the copy. Nothing else needs the hook, so it
// stays nil for every other caller and the gate logic has one implementation.
func runReflinkAdmitted(what string, background bool, onAdmit func(), argv ...string) (out []byte, queuedMs, workMs int64, err error) {
	tq := time.Now()
	wait := reflinkMaxWait
	if background {
		wait = reflinkBgMaxWait
	}
	if !reflinkGate.acquireWithin(background, wait) {
		inUse, bgInUse, fgWaiting := reflinkGate.stats()
		return nil, time.Since(tq).Milliseconds(), 0,
			reflinkBusyErr(what, wait, inUse, bgInUse, fgWaiting)
	}
	defer reflinkGate.release(background)
	queuedMs = time.Since(tq).Milliseconds()
	if onAdmit != nil {
		onAdmit()
	}
	t0 := time.Now()
	out, err = exec.Command(argv[0], argv[1:]...).CombinedOutput()
	workMs = time.Since(t0).Milliseconds()
	if queuedMs > reflinkSlowQueueMs {
		// stats() includes this op, which still holds its slot until the defer.
		inUse, bgInUse, fgWaiting := reflinkGate.stats()
		log.Printf("[host-agent] reflink contention: %s queued %dms then worked %dms (%d in flight "+
			"incl. this one, %d background, %d foreground queued) — the host-wide reflink bound is "+
			"saturated; this is disk contention on the data root, not an unhealthy sandbox",
			what, queuedMs, workMs, inUse, bgInUse, fgWaiting)
	}
	return out, queuedMs, workMs, err
}
