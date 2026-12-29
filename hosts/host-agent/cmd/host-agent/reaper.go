package main

// Reapers + emergency-kill primitives. Three concerns in this file:
//
//   1. sweepOrphanCH — finds Cloud Hypervisor processes whose sandboxID
//      isn't in our vms[] map and SIGKILLs them. Runs at startup +
//      every 60 s. Catches CHs that survived a host-agent crash or a
//      DB-side delete that didn't propagate.
//
//   2. sweepOrphanTaps — finds pt-{tap,clo,fork}-* tuntap devices that no live
//      process has open (via /proc/<pid>/fdinfo iff: lines — bulletproof
//      against pgrep's 15-char cmdline cap). Runs at startup + every 5 min.
//      Catches TAPs leaked when setupTAP succeeded but CH failed to start.
//
//   3. killCHAndWait + killCHForJailVerified — the careful stop sequence:
//      SIGTERM the process group, wait up to 2 s, SIGKILL if needed.
//      ALSO sweeps any second CH process whose --api-socket points into
//      the same jailDir (ghost from prior botched pause). Then polls
//      the rootfs flock until released — without that, the next CH on
//      the same jail hits AlreadyLocked → failed-start.
//
//      The kill is CONFIRMED, and survivors are returned to the caller.
//      SIGKILL cannot be caught, which is why it read as proof — but it is
//      not acted on while a task sits in uninterruptible sleep, and these
//      hosts wedge there for tens of minutes. Releasing a guest IP behind an
//      unconfirmed kill is how two VMs end up on one address.

import (
	"context"
	"errors"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// sweepOrphanCH SIGKILLs every Cloud Hypervisor process whose sandboxID
// isn't in our vms[] map. Called at startup, after recoverRunningVMs has
// populated vms[].
func sweepOrphanCH() {
	// scanCHProcs is the SAME /proc walk, gated on the SAME isCHArgv0
	// predicate, that reserveIPsFromLiveCH uses to decide a process is a
	// hypervisor. This used to match the literal "/usr/local/bin/cloud-hypervisor"
	// out of `pgrep -af`, which made the reaper blind to any hypervisor started
	// from another path while the IP-reservation scan still counted it — the
	// killer seeing fewer VMs than the scanner is how a live VM's address gets
	// released. One predicate, so the two cannot drift apart again.
	sockIdx, ok := scanCHProcs()
	if !ok {
		return
	}
	reaped := 0
	for apiSock, pid := range sockIdx {
		// Map socket back to sandboxID: /var/platinum/data/vms/<sandboxID>/api.sock
		parts := strings.Split(apiSock, "/")
		if len(parts) < 2 {
			continue
		}
		sandboxID := parts[len(parts)-2]
		vmsMu.Lock()
		_, tracked := vms[sandboxID]
		vmsMu.Unlock()
		if tracked {
			continue
		}
		// Held for re-adoption: recovery proved this hypervisor is alive, its
		// probe just failed. Killing it here is exactly the bug this check
		// exists to stop. Adoption and escalation both live in the retry loop
		// (recovery_pending.go), never here.
		if isPendingRecovery(sandboxID) {
			log.Printf("[host-agent] sweepOrphanCH: sparing pid=%d sbx=%s (recovery pending)", pid, sandboxID)
			continue
		}
		// Mid UFFD prefault: hold it back a round rather than block the sweep
		// (chkill_prefault.go).
		if deferOrphanKill(pid, filepath.Dir(apiSock), time.Now()) {
			continue
		}
		// Not in DB / not recovered — reap it.
		log.Printf("[host-agent] sweepOrphanCH: killing pid=%d sbx=%s (not tracked)", pid, sandboxID)
		killJailCH(pid, filepath.Dir(apiSock))
		reaped++
	}
	if reaped > 0 {
		log.Printf("[host-agent] sweepOrphanCH reaped %d orphan CH processes", reaped)
	}

	// Inverse direction: a TRACKED VM whose jailDir vanished (manual rm, disk
	// cleanup gone wrong) is unmanageable — its vsock/api sockets are gone, the
	// 30s keepalive ensurer dials ENOENT forever, and no other reaper frees the
	// CH (it's tracked, so the orphan sweep above skips it). Reap it like a
	// stale VM: kill CH, drop the entry, tear down the TAP.
	vmsMu.Lock()
	tracked := make(map[string]reportedVM, len(vms))
	for id := range vms {
		tracked[id] = reportedVMLocked(id)
	}
	vmsMu.Unlock()
	for id, seen := range tracked {
		dir := seen.vm.jailDir
		if dir == "" {
			continue
		}
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			log.Printf("[host-agent] sweepOrphanCH: jailDir %s vanished for tracked %s → reaping", dir, id)
			if unlock, ok := staleReapFence(id); ok {
				if err := reapStaleVM(id, seen); err != nil {
					log.Printf("[host-agent] sweepOrphanCH: %s: %v", id, err)
				}
				unlock()
			}
		}
	}
}

// sweepOrphanTaps deletes pt-{tap,clo,fork}-* tuntap devices that no live process has open.
//
// Why: setupTAP creates a tuntap before launching CH. If CH fails to start
// (rootfs flock, OOM, bridge cap reached, etc.) the tap leaks. Over hours
// these pile up — we've seen 20k+ orphans on a single host, exhausting the
// 1024-port bridge cap and kernel netdevice memory.
//
// In-use detection: a tuntap fd held by any process exposes its name via
// /proc/<pid>/fdinfo/<fd>'s `iff:` line. Bulletproof against pgrep cmdline
// quirks (e.g. -x silently capping at 15 chars).
//
// Race guard: a freshly-created tap exists for ~200ms before CH opens it.
// Skip taps younger than 60s by checking /sys/class/net/<name> mtime.
func sweepOrphanTaps() {
	inUse, ok := tapsInUse()
	if !ok {
		return
	}
	out, err := exec.Command("ip", "tuntap", "show").Output()
	if err != nil {
		log.Printf("[reaper] ip tuntap show: %v", err)
		return
	}
	deleted, skippedYoung := 0, 0
	for _, line := range strings.Split(string(out), "\n") {
		colon := strings.IndexByte(line, ':')
		if colon < 0 {
			continue
		}
		name := line[:colon]
		// Match only our per-VM TAPs (pt-tap-/clo-/fork-), never the bridge
		// (pt-br0). The old "aec-" prefix here was a rename leftover that
		// matched NOTHING — so this sweep silently deleted zero orphans and
		// TAPs leaked unbounded (observed 47 orphans on one host).
		if !strings.HasPrefix(name, "pt-tap-") &&
			!strings.HasPrefix(name, "pt-clo-") &&
			!strings.HasPrefix(name, "pt-fork-") {
			continue
		}
		if inUse[name] {
			continue
		}
		// A deleted VM's TAP whose teardown a burst held back: its queue owns it
		// (teardown_yield.go).
		if deferredTeardownPending(name) {
			continue
		}
		if st, err := os.Stat(filepath.Join("/sys/class/net", name)); err == nil {
			if time.Since(st.ModTime()) < 60*time.Second {
				skippedYoung++
				continue
			}
		}
		if err := exec.Command("ip", "tuntap", "del", "mode", "tap", "name", name).Run(); err == nil {
			// The link is gone, but the security registries are separate state.
			// Use the normal teardown path to remove managedTaps, nft set entries,
			// per-sandbox egress rules, proxy state, and the sandbox CA handle.
			// Leaving managedTaps behind makes reconcileL2Sets treat this deleted
			// interface as an uncovered managed port forever. Anti-spoof then stays
			// disarmed and the host advertises secretsV=0 after one orphan cleanup.
			teardownTAP(name)
			deleted++
		}
	}
	if deleted > 0 || skippedYoung > 0 {
		log.Printf("[reaper] tuntap sweep: deleted=%d in_use=%d skipped_young=%d", deleted, len(inUse), skippedYoung)
	}
	if deleted > 0 {
		// Do not leave protected delivery unavailable until the next 60-second
		// reconciler tick. The orphan was the reason coverage could not be
		// proven; recompute immediately after its state is fully released.
		ensureAntispoof()
	}
}

// killCHAndWait kills the CH process group and BLOCKS until reaped + the
// rootfs flock is released. The previous flow (SIGTERM → 3s → SIGKILL → return)
// raced loadAndResume's CH spawn against the kernel actually freeing CH's
// disk lock + api.sock — the new CH would then fail with
// `Failed to get Write lock for disk image` and die silently → failed-start.
//
// Returns the pids of any hypervisor on this jail that OUTLIVED the kill. The
// caller owns what that means: an address whose process is still running must
// not go back in the pool. An error says that the VM may still run: one outlived
// the kill, or nothing here proves that none is left. One that is stuck in its
// own exit is a survivor without an error: no vCPU of it runs.
// How long killCHAndWait gives a hypervisor to exit after SIGTERM, and then to
// be reaped after SIGKILL. A healthy exit, even unmapping a large guest, takes
// well under a second; the reap timeout only has to outlast the slowest of
// those, not a wedged exit, which never ends. Vars so tests need not wait.
var (
	chTermGrace   = 2 * time.Second
	chReapTimeout = 60 * time.Second
	// Injected so a test can stand in a reap that never returns.
	chProcessWait = func(p *os.Process) { _, _ = p.Wait() }
)

func containsPid(pids []int, pid int) bool {
	for _, p := range pids {
		if p == pid {
			return true
		}
	}
	return false
}

func killCHAndWait(cmd *exec.Cmd, jailDir string) (survivors []int, alive error) {
	// Before ANY signal (SIGTERM ends CH just as surely): an ondemand restore
	// still prefaulting is paused and waited for, bounded (chkill_prefault.go).
	// This one gate covers every teardownVM caller (stop, delete, failed
	// resume/restore, guest-not-ready, boot watchdog) and reapStaleVM.
	awaitUFFDPrefaultBeforeKill(jailDir, func() bool {
		if cmd != nil && cmd.Process != nil {
			return chPidAlive(cmd.Process.Pid)
		}
		return jailMayHaveCH(jailDir)
	})
	defer func() {
		if len(survivors) == 0 && alive == nil {
			clearUFFDSessionMarker(jailDir) // the session is over
		}
	}()
	if cmd != nil && cmd.Process != nil {
		pid := cmd.Process.Pid
		// PT_TEARDOWN_IDLE_WEIGHT=1 (teardown_idle.go): past the prefault gate,
		// the exit yields its CPU to live VMs for chTermGrace at most.
		putBack := teardownYield(pid)
		_ = syscall.Kill(-pid, syscall.SIGTERM)
		done := make(chan struct{})
		// Captured here: the reap goroutine can outlive this call (a wedged
		// exit is abandoned below), and must not load the package var after a
		// test restores it.
		wait := chProcessWait
		go func() { wait(cmd.Process); close(done) }()
		select {
		case <-done:
		case <-time.After(chTermGrace):
			putBack() // a slow exit gets its weight back before the SIGKILL and the reap wait
			_ = syscall.Kill(-pid, syscall.SIGKILL)
			// Followed off this path (ch_stuck_exit.go): one still here
			// chStuckExitAfter from now is reported and alerted, even if the
			// agent restarts meanwhile (its start scan finds it again).
			watchKilledCHExit(filepath.Base(jailDir), pid)
			// Wait for the reap, but not forever. A hypervisor restored with
			// memory_restore_mode=ondemand can deadlock in its OWN exit: every
			// thread parks in exit_mm waiting for mmap_lock to read, uffd-handler
			// parks in userfaultfd_release waiting for it to write, and KVM's
			// async-PF kworkers fault on the uffd-registered RAM. SIGKILL is
			// already delivered; only a reboot ends such a process (procread.go
			// has the 2026-09-24 incident). Prod 2026-10-16: 8 of them across 4
			// hosts, 24-82 h old. An unbounded wait here parked the stop that
			// issued it, and with it the sandbox's snapshot-lifecycle fence the
			// stop holds (pauseAndSave), so every later /start of that box
			// blocked at lockSnapLifecycle without a log line until the control
			// plane timed it out: two Kortix boxes, a start every ~45 min, each
			// a 5-minute hang, for over a day.
			//
			// The process still holds its TAP, guest IP, vsock CID and rootfs
			// lock, so it is reported as a SURVIVOR: both callers then hold the
			// address and keep the TAP and disk, exactly as for any hypervisor
			// that outlived the kill. The reap is left running so the entry
			// clears itself if the kernel ever lets go.
			select {
			case <-done:
			case <-time.After(chReapTimeout):
				log.Printf("[host-agent] killCHAndWait: cloud-hypervisor pid %d (jail %s) was SIGKILLed %s ago and is still not reaped: "+
					"it is wedged in its own exit (uninterruptible, cleared only by a reboot). Holding its address, TAP and disk; "+
					"not waiting for it any longer.", pid, jailDir, chReapTimeout)
				survivors = append(survivors, pid)
			}
		}
	}

	// Belt-and-braces: also kill any OTHER cloud-hypervisor processes whose
	// --api-socket points into this jailDir. The vms[] entry might track only
	// one Cmd handle, but a restart/recovery cycle (or a previous botched
	// pause) can leave a second CH running on the same jail — that ghost
	// holds the rootfs flock and a subsequent --restore hits AlreadyLocked
	// → failed-start. The scan is cheap; ~5 ms.
	//
	// Survivors are RETURNED rather than logged and dropped. For a tracked
	// child the Wait above is already proof of death, but a recovery-rebuilt
	// entry has cmd == nil and never reaches it, so this is the only proof
	// those paths get — and teardownVM must not release an address on a
	// process that is still running.
	outlived, alive := killCHForJailPids(jailDir) // gated above already
	for _, pid := range outlived {
		watchKilledCHExit(filepath.Base(jailDir), pid)
		if !containsPid(survivors, pid) {
			survivors = append(survivors, pid)
		}
	}

	// CH may release the flock asynchronously (kernel close-on-exit). Poll the
	// rootfs file with a non-blocking exclusive flock until it succeeds, capped
	// at 10s. Without this, the next CH on the SAME jail dir hits
	// `AlreadyLocked` and exits → failed-start.
	rootfs := filepath.Join(jailDir, "rootfs.ext4")
	if _, err := os.Stat(rootfs); err == nil {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			f, err := os.OpenFile(rootfs, os.O_RDWR, 0)
			if err != nil {
				time.Sleep(50 * time.Millisecond)
				continue
			}
			if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err == nil {
				_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
				f.Close()
				return survivors, alive
			}
			f.Close()
			time.Sleep(50 * time.Millisecond)
		}
		log.Printf("[host-agent] killCHAndWait: rootfs %s still locked after 10s; resume may fail with AlreadyLocked", rootfs)
	}
	return survivors, alive
}

// sweepUnusedTemplateRootfs deletes /var/platinum/data/templates/<name>/rootfs.ext4
// files for templates that:
//  1. have no live VMs referencing them (no overlay in vms/<sbx>/ was
//     reflinked from this rootfs in the last hour — approximated via the
//     template dir's atime),
//  2. have a chunked manifest in S3 (so we can re-materialize on demand),
//  3. haven't been used in PT_TEMPLATE_EVICT_AFTER_HOURS hours (default 72).
//
// The cas-chunks dir is left alone — those are content-addressed and tiny
// per-chunk, so the dedup savings far outweigh the storage cost of keeping
// them warm. We only evict the reassembled rootfs.ext4 (256 MB - 8 GB per
// template), which can be rebuilt from local chunks in ~100 ms (zero-S3-
// fetch path) or from S3 in a couple seconds.
//
// Called from a 5-min ticker in main.go. Stays well below the live-spawn
// path's hot loops — no impact on tail latency for spawns.
func sweepUnusedTemplateRootfs() {
	evictAfterH, err := strconv.Atoi(os.Getenv("PT_TEMPLATE_EVICT_AFTER_HOURS"))
	if err != nil || evictAfterH <= 0 {
		evictAfterH = 72
	}
	cutoff := time.Now().Add(-time.Duration(evictAfterH) * time.Hour)
	templatesDir := filepath.Join(dataRoot, "templates")
	entries, err := os.ReadDir(templatesDir)
	if err != nil {
		return
	}

	// Skip dirs that are referenced by any live VM rootfs.ext4 — check the
	// per-VM overlay dirs and read their reflink-source via the
	// filesystem's xfs_io / FIEMAP. Cheap approximation: any template
	// whose rootfs was touched in the last hour is "in use".
	recentCutoff := time.Now().Add(-1 * time.Hour)
	evicted := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if name == "_kernel" {
			continue
		} // never evict the kernel dir
		rootfsPath := filepath.Join(templatesDir, name, "rootfs.ext4")
		fi, err := os.Stat(rootfsPath)
		if err != nil {
			continue
		}
		// Has it been used recently? mtime/atime works as a coarse proxy —
		// XFS reflink-copy bumps the SOURCE's atime when we read for the
		// reflink. If atime is unsupported by the mount (noatime), use
		// mtime as fallback.
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			continue
		}
		lastTouchedNs := st.Atim.Nano()
		if lastTouchedNs == 0 {
			lastTouchedNs = fi.ModTime().UnixNano()
		}
		lastTouched := time.Unix(0, lastTouchedNs)
		if lastTouched.After(recentCutoff) {
			continue
		} // touched in last hour, skip
		if lastTouched.After(cutoff) {
			continue
		} // within retention window, skip
		// Final guard: don't evict unless we can prove the template lives in
		// S3 (so we can re-materialize on the next spawn). The fast proof is
		// the .manifest-etag sidecar the CAS materializer writes after a
		// successful download. But legacy/build-materialized rootfs files
		// (e.g. kortix-ppwarm / kortix-default from before the sidecar path)
		// never wrote one, so they pinned 8-20 GB forever despite being fully
		// S3-backed. Fallback: if the sidecar is absent, HEAD the template's
		// S3 manifest (key handed down by the CP in the heartbeat) — a 200
		// proves S3-backing just as well, and only then do we evict.
		if _, sErr := os.Stat(rootfsPath + ".manifest-etag"); sErr != nil {
			if !templateManifestBackedInS3(name) {
				continue
			}
		}
		if err := os.Remove(rootfsPath); err != nil {
			log.Printf("[template-evict] %s: remove failed: %v", name, err)
			continue
		}
		_ = os.Remove(rootfsPath + ".manifest-etag")
		cas.RemoveTemplateSeed(rootfsPath)
		removeTemplateVariants(rootfsPath) // template_pregrow.go
		evicted++
		log.Printf("[template-evict] %s last-touched=%s (>%dh) → rootfs.ext4 removed (chunks kept for re-materialize)",
			name, lastTouched.Format(time.RFC3339), evictAfterH)
	}
	if evicted > 0 {
		log.Printf("[template-evict] freed %d template rootfs file(s)", evicted)
	}
}

// templateManifestBackedInS3 reports whether the template dir `name` has a
// live S3 manifest — used as the sidecar-less fallback proof-of-S3-backing in
// sweepUnusedTemplateRootfs. The manifest key comes from the CP heartbeat
// (templateManifest map). Conservative on every failure mode: no S3 client, no
// key for this dir, or a HEAD error all return false so we keep the rootfs.
func templateManifestBackedInS3(name string) bool {
	if s3Client == nil {
		return false
	}
	evictStateMu.RLock()
	key := templateManifest[name]
	evictStateMu.RUnlock()
	if key == "" {
		return false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, _, exists, err := s3Client.Stat(ctx, key)
	if err != nil {
		log.Printf("[template-evict] %s: manifest HEAD %s failed (%v) — keeping rootfs", name, key, err)
		return false
	}
	return exists
}

// sweepUnusedSnapshotTemplates evicts snapshot-templates/<name> dirs (warm
// CH-snapshot artefacts: rootfs-template.ext4 + memory-ranges + config/state,
// ~25 GB each) that are BOTH:
//  1. NOT in the CP-provided keep-set (the seed-baker's desired snapshots:
//     static/dynamic pools + active/recent stateful templates), and
//  2. atime-stale beyond PT_TEMPLATE_EVICT_AFTER_HOURS (default 72; the SAME
//     knob the rootfs evictor uses — no new env).
//
// Orphaned snapshots (retired warm-pool leftovers, deprecated stateful
// captures) otherwise pin ~25 GB apiece forever — the rootfs evictor only ever
// touched templates/, never snapshot-templates/ (57 dirs × 25 GB = 1.2 TB/host
// observed in prod). Removing an orphan is safe: a template's rootfs is durable
// in S3 CAS, so a spawn cold-boots from S3 if the warm snapshot is gone (the
// "missing snapshot ⇒ cold-boot fallback" invariant).
//
// FAIL-CLOSED: if the keep-set is empty (CP hasn't sent one yet, or a query
// hiccup blanked it), we evict NOTHING — a wrong keep-set can never wipe a live
// stateful snapshot. Called from the same 1 h ticker as sweepUnusedTemplateRootfs.
func sweepUnusedSnapshotTemplates() {
	evictStateMu.RLock()
	keep := keepSnapshotSet
	evictStateMu.RUnlock()
	// No keep-set yet → do nothing. Never evict without an authoritative list.
	if len(keep) == 0 {
		return
	}
	evictAfterH, err := strconv.Atoi(os.Getenv("PT_TEMPLATE_EVICT_AFTER_HOURS"))
	if err != nil || evictAfterH <= 0 {
		evictAfterH = 72
	}
	cutoff := time.Now().Add(-time.Duration(evictAfterH) * time.Hour)
	snapDir := filepath.Join(dataRoot, "snapshot-templates")
	entries, err := os.ReadDir(snapDir)
	if err != nil {
		return
	}
	evicted := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if name == "" || strings.ContainsAny(name, "/") || strings.Contains(name, "..") {
			continue
		}
		if _, live := keep[name]; live {
			continue // seed-baker wants this snapshot alive — keep it
		}
		// Staleness by atime of the snapshot's rootfs (bumped on every
		// restore_clone read). Fall back to the dir mtime if atime is
		// unavailable (noatime mounts / missing rootfs file).
		dir := filepath.Join(snapDir, name)
		lastTouched := snapshotLastTouched(dir)
		if lastTouched.IsZero() || lastTouched.After(cutoff) {
			continue // touched within the retention window — keep it
		}
		if err := os.RemoveAll(dir); err != nil {
			log.Printf("[snapshot-evict] %s: remove failed: %v", name, err)
			continue
		}
		evicted++
		log.Printf("[snapshot-evict] %s last-touched=%s (>%dh, not in keep-set) → snapshot dir removed (cold-boot from S3 is the fallback)",
			name, lastTouched.Format(time.RFC3339), evictAfterH)
	}
	if evicted > 0 {
		log.Printf("[snapshot-evict] freed %d orphaned snapshot-template dir(s)", evicted)
		// Their baked addresses go back to the pool (template_ip_claims.go).
		refreshTemplateIPClaims()
	}
}

// snapshotLastTouched returns the newest atime among a snapshot dir's rootfs
// files (rootfs-template.ext4, then any *.ext4), falling back to the dir's own
// mtime. A restore_clone reflink-reads the rootfs, bumping its atime, so this
// is a faithful "last actually used" signal. Zero time ⇒ can't tell ⇒ caller
// treats it as not-stale (keeps the dir).
func snapshotLastTouched(dir string) time.Time {
	candidates := []string{filepath.Join(dir, "rootfs-template.ext4")}
	if ents, err := os.ReadDir(dir); err == nil {
		for _, ent := range ents {
			if !ent.IsDir() && strings.HasSuffix(ent.Name(), ".ext4") {
				candidates = append(candidates, filepath.Join(dir, ent.Name()))
			}
		}
	}
	var newest time.Time
	for _, p := range candidates {
		fi, err := os.Stat(p)
		if err != nil {
			continue
		}
		t := fi.ModTime()
		if st, ok := fi.Sys().(*syscall.Stat_t); ok && st.Atim.Nano() != 0 {
			t = time.Unix(0, st.Atim.Nano())
		}
		if t.After(newest) {
			newest = t
		}
	}
	if newest.IsZero() {
		if fi, err := os.Stat(dir); err == nil {
			newest = fi.ModTime()
		}
	}
	return newest
}

// killPid is the process-kill primitive, indirected ONLY so a test can simulate
// the one case that matters and cannot be manufactured: a task in
// uninterruptible sleep, where SIGKILL is delivered and nothing happens. There
// is no signal handler to fake — SIGKILL has none — so the seam has to be here.
var killPid = func(p *os.Process) error { return p.Kill() }

// chKillVerifyTimeout bounds the wait for a SIGKILL to take effect. Anything
// runnable dies in milliseconds; what outlasts this is a task parked in
// uninterruptible (D) sleep, where the signal is delivered but cannot be acted
// on until the task leaves the kernel. For that case 5 s and 5 min give the
// same answer, and the caller must not block a command handler to find out.
var chKillVerifyTimeout = 5 * time.Second // a var so tests need not wait

// liveCHPidsForJail returns the pids of every LIVE cloud-hypervisor that was
// started for jailDir. known is false when one that may be such a hypervisor, or
// /proc itself, could not be read: no pid then does not say that none is left.
//
// It looks at the processes themselves, never at api.sock: a hypervisor goes on
// running when the name of its socket is gone. While the scopes are proven to
// hold every hypervisor (chscope.go) only those of this sandbox are read, so
// asking about one that stopped long ago costs no walk of /proc.
//
// What a hypervisor is, isCHArgv0 says, the SAME predicate reserveIPsFromLiveCH
// uses. The previous implementation matched the literal string
// "/usr/local/bin/cloud-hypervisor" out of `pgrep -af` output, while isCHArgv0
// accepts any argv0 whose basename is cloud-hypervisor — so the scanner's
// population was a strict SUPERSET of the killer's, and callers released the
// addresses of the difference. One predicate for both is the only way that
// asymmetry stays fixed.
//
// chUnreadPid is the last process that such a look could neither read nor place
// in a VM's scope (-1: /proc itself).
func liveCHPidsForJail(jailDir string) (pids []int, known bool) {
	var procs []string
	if sbx := sandboxOfSock(filepath.Join(jailDir, "api.sock")); sbx != "" && chScopeExact.Load() {
		procs, known = chScopeProcs(chScopeDir, sbx)
	}
	if !known {
		ents, err := os.ReadDir(chProcRoot)
		if err != nil {
			chUnreadPid.Store(-1)
			return nil, false
		}
		for _, e := range ents {
			procs = append(procs, e.Name())
		}
	}
	known = true
	for _, p := range procs {
		pid, err := strconv.Atoi(p)
		if err != nil || pid <= 0 || !procMayBeCH(chProcRoot, p) {
			continue // comm rules it out without touching its memory (procread.go)
		}
		is, sure := isCHOfJail(p, jailDir)
		if is {
			pids = append(pids, pid)
		}
		if !sure {
			chUnreadPid.Store(int64(pid))
			known = false
		}
	}
	return pids, known
}

// chUnreadTold is the chUnreadPid that was last alerted about.
var chUnreadPid, chUnreadTold atomic.Int64

// isCHOfJail reports whether a process is a live hypervisor of jailDir, by its
// --api-socket argument. known is false when nothing tells.
func isCHOfJail(pid, jailDir string) (is, known bool) {
	b, err := procCmdline(pid)
	if err == nil {
		// A zombie has no argv left: it reads as gone, not as a survivor.
		fields := strings.Split(strings.TrimRight(string(b), "\x00"), "\x00")
		i := slices.Index(fields, "--api-socket")
		return isCHArgv0(fields[0]) && i > 0 && i+1 < len(fields) && fields[i+1] == filepath.Join(jailDir, "api.sock"), true
	}
	if os.IsNotExist(err) || errors.Is(err, syscall.ESRCH) || procExiting(pid) {
		return false, true // gone, or inside its own exit: no vCPU of it runs (procread.go)
	}
	return chInScopeOf(pid, filepath.Base(jailDir))
}

func jailMayHaveCH(jailDir string) bool {
	pids, known := liveCHPidsForJail(jailDir)
	return len(pids) > 0 || !known
}

// killJailCH SIGKILLs pid if it still is a hypervisor of jailDir. The handle (a
// pidfd) is taken before that look: a number the kernel has given to another
// process since the caller found it is never hit.
func killJailCH(pid int, jailDir string) {
	p, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	defer p.Release()
	if is, _ := isCHOfJail(strconv.Itoa(pid), jailDir); is {
		// Best-effort reap is the parent's job (systemd, or a previous
		// host-agent); you cannot waitpid on someone else's child.
		_ = killPid(p)
	}
}

// killCHForJailVerified SIGKILLs every cloud-hypervisor bound to jailDir and
// then CONFIRMS they are gone, returning the pids that are still alive, and an
// error for as long as nothing proves that none is.
//
// The confirmation is the whole point. Its predecessor sent the signal and
// returned immediately, and every caller went on to tear down the TAP and
// release the guest IP of a process it had not checked was dead. SIGKILL cannot
// be caught, so that reads as safe — but it does not take effect on a task in D
// state, and these hosts have a documented, recurring D-state wedge (cp
// --reflink parked in XFS AGF buffer-lock contention for tens of minutes). The
// result is an address returned to the free pool while a live VM is still using
// it, which allocIP then hands to a second VM: DNS resolves, TCP dies.
//
// Returns nil when everything died, which is the overwhelmingly common case.
func killCHForJailVerified(jailDir string) (survivors []int, err error) {
	if !jailMayHaveCH(jailDir) {
		return nil, nil
	}
	awaitUFFDPrefaultBeforeKill(jailDir, func() bool { return jailMayHaveCH(jailDir) })
	survivors, err = killCHForJailPids(jailDir)
	if err == nil {
		clearUFFDSessionMarker(jailDir)
	}
	return survivors, err
}

// killCHForJailPids is killCHForJailVerified without the prefault gate, for a
// caller that has already passed it.
func killCHForJailPids(jailDir string) (survivors []int, err error) {
	for deadline := time.Now().Add(chKillVerifyTimeout); ; time.Sleep(100 * time.Millisecond) {
		pids, known := liveCHPidsForJail(jailDir)
		if len(pids) == 0 && known {
			return nil, nil
		}
		if !time.Now().Before(deadline) {
			if len(pids) == 0 {
				return nil, errors.New("not every process could be read, so its hypervisor may still run")
			}
			return pids, fmt.Errorf("cloud-hypervisor pid(s) %v survived SIGKILL after %s (uninterruptible I/O wedge)", pids, chKillVerifyTimeout)
		}
		for _, pid := range pids {
			killJailCH(pid, jailDir)
		}
	}
}

// tapsInUse is every TAP name some process holds open (its fdinfo's iff: line),
// and false when /proc cannot be read.
func tapsInUse() (map[string]bool, bool) {
	inUse := map[string]bool{}
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return nil, false
	}
	for _, p := range procs {
		if _, err := strconv.Atoi(p.Name()); err != nil {
			continue
		}
		fdinfoDir := filepath.Join("/proc", p.Name(), "fdinfo")
		fds, err := os.ReadDir(fdinfoDir)
		if err != nil {
			continue
		}
		for _, fd := range fds {
			data, err := os.ReadFile(filepath.Join(fdinfoDir, fd.Name()))
			if err != nil {
				continue
			}
			for _, line := range strings.Split(string(data), "\n") {
				if !strings.HasPrefix(line, "iff:") {
					continue
				}
				name := strings.TrimSpace(strings.TrimPrefix(line, "iff:"))
				if name != "" {
					inUse[name] = true
				}
			}
		}
	}
	return inUse, true
}
