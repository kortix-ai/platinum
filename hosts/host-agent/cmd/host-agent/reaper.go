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
//   3. killCHAndWait + killOrphanCHForJail — the careful stop sequence:
//      SIGTERM the process group, wait up to 2 s, SIGKILL if needed.
//      ALSO sweeps any second CH process whose --api-socket points into
//      the same jailDir (ghost from prior botched pause). Then polls
//      the rootfs flock until released — without that, the next CH on
//      the same jail hits AlreadyLocked → failed-start.

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// sweepOrphanCH SIGKILLs every Cloud Hypervisor process whose sandboxID
// isn't in our vms[] map. Called at startup, after recoverRunningVMs has
// populated vms[].
func sweepOrphanCH() {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil {
		return
	}
	reaped := 0
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") {
			continue
		}
		fields := strings.Fields(line)
		pid := fields[0]
		// Pull --api-socket path from cmdline
		var apiSock string
		for i, f := range fields {
			if f == "--api-socket" && i+1 < len(fields) {
				apiSock = fields[i+1]
				break
			}
		}
		if apiSock == "" {
			continue
		}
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
			log.Printf("[host-agent] sweepOrphanCH: sparing pid=%s sbx=%s (recovery pending)", pid, sandboxID)
			continue
		}
		// Not in DB / not recovered — reap it.
		log.Printf("[host-agent] sweepOrphanCH: killing pid=%s sbx=%s (not tracked)", pid, sandboxID)
		if p, err := strconv.Atoi(pid); err == nil {
			syscall.Kill(p, syscall.SIGKILL)
			reaped++
		}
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
	tracked := make(map[string]string, len(vms))
	for id, v := range vms {
		tracked[id] = v.jailDir
	}
	vmsMu.Unlock()
	for id, dir := range tracked {
		if dir == "" {
			continue
		}
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			log.Printf("[host-agent] sweepOrphanCH: jailDir %s vanished for tracked %s → reaping", dir, id)
			reapStaleVM(id)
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
	inUse := map[string]bool{}
	procs, err := os.ReadDir("/proc")
	if err != nil {
		return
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
		if st, err := os.Stat(filepath.Join("/sys/class/net", name)); err == nil {
			if time.Since(st.ModTime()) < 60*time.Second {
				skippedYoung++
				continue
			}
		}
		if err := exec.Command("ip", "tuntap", "del", "mode", "tap", "name", name).Run(); err == nil {
			deleted++
		}
	}
	if deleted > 0 || skippedYoung > 0 {
		log.Printf("[reaper] tuntap sweep: deleted=%d in_use=%d skipped_young=%d", deleted, len(inUse), skippedYoung)
	}
}

// killCHAndWait kills the CH process group and BLOCKS until reaped + the
// rootfs flock is released. The previous flow (SIGTERM → 3s → SIGKILL → return)
// raced loadAndResume's CH spawn against the kernel actually freeing CH's
// disk lock + api.sock — the new CH would then fail with
// `Failed to get Write lock for disk image` and die silently → failed-start.
func killCHAndWait(cmd *exec.Cmd, jailDir string) {
	if cmd != nil && cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
		done := make(chan struct{})
		go func() { _, _ = cmd.Process.Wait(); close(done) }()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-done // ALWAYS wait for reap, no early return
		}
	}

	// Belt-and-braces: also kill any OTHER cloud-hypervisor processes whose
	// --api-socket points into this jailDir. The vms[] entry might track only
	// one Cmd handle, but a restart/recovery cycle (or a previous botched
	// pause) can leave a second CH running on the same jail — that ghost
	// holds the rootfs flock and a subsequent --restore hits AlreadyLocked
	// → failed-start. pgrep is cheap; ~5 ms.
	killOrphanCHForJail(jailDir)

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
				return
			}
			f.Close()
			time.Sleep(50 * time.Millisecond)
		}
		log.Printf("[host-agent] killCHAndWait: rootfs %s still locked after 10s; resume may fail with AlreadyLocked", rootfs)
	}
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
		if strings.HasPrefix(name, reflinkchkPrefix) {
			continue
		} // never touch an in-flight reflink probe dir
		rootfsPath := filepath.Join(templatesDir, name, "rootfs.ext4")
		fi, err := os.Stat(rootfsPath)
		if err != nil {
			continue
		}
		// Last-used resolution. NOTE: under a noatime mount st.Atim is NONZERO
		// (it holds the creation / last-explicit-touch time and is NOT bumped by
		// the reflink read), so the atime branch below is the live one and a
		// hot-but-old template would look stale — the eviction regression. The
		// authoritative signal is the explicit `.last-used` sidecar (written on
		// every reflink use + at startup grandfather); resolveLastTouched folds it
		// in as max(sidecar, stat), with the stat value as the never-epoch fallback.
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			continue
		}
		lastTouchedNs := st.Atim.Nano()
		if lastTouchedNs == 0 {
			lastTouchedNs = fi.ModTime().UnixNano()
		}
		lastTouched := resolveLastTouched(filepath.Join(templatesDir, name), time.Unix(0, lastTouchedNs))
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
		// Remove the explicit last-used sidecar only AFTER the rootfs is gone.
		removeLastUsed(filepath.Join(templatesDir, name))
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
//     static/dynamic pools + every stateful-<id> for a ready capture=stateful
//     template), and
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
	}
}

// snapshotLastTouched returns a snapshot dir's "last actually used" time. It takes
// the newest atime/mtime among the dir's rootfs files (rootfs-template.ext4, then
// any *.ext4), falling back to the dir's own mtime, then folds in the explicit
// `.last-used` sidecar via resolveLastTouched. NOTE: under a noatime mount the
// rootfs atime is frozen at build time (the reflink read does NOT bump it), so a
// warm snapshot restored constantly would look stale — the sidecar (written on
// every restore_clone use + at grandfather) is the authoritative signal. Zero time
// ⇒ can't tell ⇒ caller treats it as not-stale (keeps the dir).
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
	return resolveLastTouched(dir, newest)
}

// killOrphanCHForJail finds and kills any cloud-hypervisor processes whose
// --api-socket sits inside the given jail directory. Used by killCHAndWait to
// catch ghost CH processes that escape the tracked Cmd handle.
func killOrphanCHForJail(jailDir string) {
	out, err := exec.Command("pgrep", "-af", "cloud-hypervisor").Output()
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(out), "\n") {
		if line == "" || !strings.Contains(line, "/usr/local/bin/cloud-hypervisor") {
			continue
		}
		if !strings.Contains(line, jailDir) {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 1 {
			continue
		}
		pid, _ := strconv.Atoi(fields[0])
		if pid <= 0 {
			continue
		}
		_ = syscall.Kill(pid, syscall.SIGKILL)
		// Best-effort reap; on Linux you can't waitpid on someone else's child,
		// but the parent (typically systemd or the previous host-agent) handles
		// the SIGCHLD. We just need the flock released, which the kernel does
		// on close-on-exit.
	}
}
