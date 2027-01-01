package main

// Reapers. Two concerns in this file:
//
//   1. sweepOrphanCH — finds Cloud Hypervisor processes that are on none of
//      our books and ends their VMs. Runs at startup + every 60 s. Catches CHs
//      that survived a host-agent crash or a DB-side delete that didn't
//      propagate.
//
//   2. sweepOrphanTaps — finds pt-{tap,clo,fork}-* tuntap devices that no live
//      process has open (via /proc/<pid>/fdinfo iff: lines — bulletproof
//      against pgrep's 15-char cmdline cap). Runs at startup + every 5 min.
//      Catches TAPs leaked when setupTAP succeeded but CH failed to start.
//
// How a VM is ended is in vm_end.go.

import (
	"context"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"log"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// sweepOrphanCH ends every VM of this host that is on none of the agent's books, and
// every tracked one that has lost its jail. Called at startup, after recoverRunningVMs
// has populated vms[], and every 60 s.
func sweepOrphanCH() {
	byVM, _ := scanVMs() // one that it cannot place is there again in a minute
	reap := map[string]reportedVM{}
	vmsMu.Lock()
	tracked := maps.Clone(vms)
	for id, pids := range byVM {
		switch now := reportedVMLocked(id); {
		case now.vm != nil || endingVMs[id] != nil:
		case now.pending != nil:
			// Held for re-adoption: recovery proved this hypervisor is alive, its
			// probe just failed. Killing it here is exactly the bug this check
			// exists to stop. Adoption and escalation both live in the retry loop
			// (recovery_pending.go), never here.
			log.Printf("[host-agent] sweepOrphanCH: sparing pid=%d sbx=%s (recovery pending)", pids[0], id)
		default:
			// Not in DB / not recovered — reap it.
			log.Printf("[host-agent] sweepOrphanCH: killing pid=%d sbx=%s (not tracked)", pids[0], id)
			reap[id] = now
		}
	}
	vmsMu.Unlock()

	// Inverse direction: a TRACKED VM whose jailDir vanished (manual rm, disk
	// cleanup gone wrong) is unmanageable — its vsock/api sockets are gone, the
	// 30s keepalive ensurer dials ENOENT forever, and no other reaper frees the
	// CH (it's tracked, so the orphan sweep above skips it).
	for id, v := range tracked {
		if v.jailDir == "" {
			continue
		}
		if _, err := os.Stat(v.jailDir); os.IsNotExist(err) {
			vmsMu.Lock()
			now := reportedVMLocked(id)
			vmsMu.Unlock()
			if now.vm == v {
				log.Printf("[host-agent] sweepOrphanCH: jailDir %s vanished for tracked %s → reaping", v.jailDir, id)
				reap[id] = now
			}
		}
	}

	ended := make(chan struct{}, len(reap))
	for id, seen := range reap {
		go func() {
			defer guard("sweepOrphanCH")
			defer func() { ended <- struct{}{} }()
			unlock, ok := staleReapFence(id)
			if !ok {
				return // somebody works on that sandbox: the next sweep looks again
			}
			defer unlock()
			if err := reapStaleVM(id, seen); err != nil {
				log.Printf("[host-agent] sweepOrphanCH: %s: %v", id, err)
			}
		}()
	}
	// One that is slow to end does not hold up the agent's start.
	limit := time.After(5 * time.Second)
	for range reap {
		select {
		case <-ended:
		case <-limit:
			return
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
