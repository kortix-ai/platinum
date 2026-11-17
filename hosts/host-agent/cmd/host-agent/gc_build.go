package main

// Build-store garbage collection + build-disk headroom guard.
//
// The template build path (buildTemplateFrom{Image,Spec,Context} → podman +
// template-from-docker.sh) accumulates two kinds of debris that NOTHING reclaimed
// before, and which — on the OS root disk — filled it to 95% and made every
// kortix-default base build ENOSPC mid-extraction (2026-07-07 outage):
//
//   1. podman IMAGES. Every from-spec/from-context build tags an `aec-build/<name>`
//      image; every from-image build pulls a base (kortix pulls a ~6 GB base every
//      rebuild). podman never GCs these on its own — 1145 images / 85 GB had piled
//      up. `podman image prune` had never run on the host.
//   2. BUILD SCRATCH. template-from-docker.sh stages the rootfs tar + extracted tree
//      under a mktemp dir; a build KILLED by SIGKILL (cancellation, OOM) skips the
//      script's own `rm -rf "$WORK"` EXIT trap and leaks a multi-GB scratch dir.
//
// This file adds a leader-independent, host-local reaper (podman is host-local, so
// no CP coordination is needed — unlike CAS chunks which are S3-shared) plus a
// headroom guard that logs LOUD before the disk fills. Wired into the hourly GC
// loop in main.go and invoked opportunistically after each build.
//
// Safety: prune only removes UNUSED images (`podman image prune` never touches an
// image backing a running container, and our builds don't leave containers around)
// and scratch dirs OLDER than a grace window (so an in-flight build is never
// touched). A wrongly pruned image just re-pulls/re-builds on the next request —
// never data loss. Existing template rootfs.ext4 files and running VMs are never
// touched here (that's sweepUnusedTemplateRootfs / the reconciler's job).
//
// "Unused" is NOT safe against a CONCURRENT build, though. A build's newest
// intermediate layer is untagged and has no children yet — dangling by the
// prune's definition — so a prune fired while a neighbour build is mid-step
// deletes the layer out from under it and the build dies with a bare
// `podman build: exit status 1` (prod 2026-08-21: three kortix builds ran
// concurrently, the first to finish pruned 8 images, the slowest died 2s
// later). So every prune first takes ALL buildGate slots, non-blocking: if any
// build holds a slot the prune is skipped (the last build to finish, or the
// hourly GC, prunes once the host is idle), and while a prune does run, a new
// build queues behind it in acquireBuildSlot exactly like it would behind
// another build.

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// buildScratchDir is where template-from-docker.sh stages its WORK dir (see the
// PT_BUILD_TMP default in the script). Keeping it on the data disk both avoids the
// small root disk AND lets this reaper find leaked scratch in one known place.
func buildScratchDir() string { return filepath.Join(dataRoot, "build-tmp") }

// buildScratchGrace is how long a scratch dir must be idle before we consider it
// leaked. Real builds finish in minutes; 6 h is comfortably past any live build
// (the host-agent's own build timeout is far shorter) so we never race one.
const buildScratchGrace = 6 * time.Hour

// gcBuildStore reclaims build debris: leaked scratch dirs + unused podman images.
// Best-effort and non-fatal — logs what it frees, never aborts the host-agent.
func gcBuildStore() {
	reapBuildScratch()
	reapBuildLeaves(time.Now())
	// Keep the layer cache unless the disk needs the space. A build that starts
	// warm is worth hundreds of seconds; a build that ENOSPCs is worth nothing.
	free := layerCacheFreePct()
	switch {
	case shouldEvictLayerCache(free):
		log.Printf("[build-gc] data disk %d%% free (<%d%%) — evicting the podman layer cache too", free, buildCacheEvictPct)
		prunePodmanImagesAll()
	case buildRootless() && shouldYieldRootfulCache(free):
		log.Printf("[build-gc] data disk %d%% free (<%d%%, the stop-snapshot line) — evicting the rootful layer cache; rootless builds keep theirs", free, rootfulCacheYieldPct)
		podmanImagePrune(true, false)
	default:
		prunePodmanImages()
	}
}

// reapBuildLeaves removes the empty per-build cgroup leaves killed builds leave
// in the build slice. crun removes a rootful build's b-<n> leaf when the build
// ends, and the agent a rootless build's r-<n>, but a build SIGKILLed by a
// cancel, a ceiling or an agent restart leaves its leaf behind (26 on one Dev
// host's old top-level cgroup, 2026-10-29). A leaf is removed only once the
// time in its own name is past twice buildWallCeiling, so a starting build's
// still-empty leaf is never raced, and rmdir itself refuses one that holds a
// process. Nothing else under the slice is touched: systemd's scopes and the
// rootless launcher's shared leaf do not have that name. The top-level
// pt-builds.slice cgroup the leaves were made in before 2026-10-29 is swept the
// same way; nothing creates leaves there any more.
func reapBuildLeaves(now time.Time) int {
	n := 0
	for _, rel := range []string{l2iso.BuildSlice, legacyBuildCgroup} {
		dir := filepath.Join(buildCgroupRoot, rel)
		entries, err := os.ReadDir(dir)
		if err != nil {
			continue
		}
		removed := 0
		for _, e := range entries {
			started, ok := buildLeafTime(e.Name())
			if !e.IsDir() || !ok || now.Sub(started) < 2*buildWallCeiling {
				continue
			}
			if os.Remove(filepath.Join(dir, e.Name())) == nil {
				removed++
			}
		}
		if removed > 0 {
			log.Printf("[build-gc] removed %d empty cgroup leaf(s) killed builds left in %s", removed, dir)
		}
		n += removed
	}
	return n
}

// legacyBuildCgroup is the top-level cgroup podman's leaves were made in while
// --cgroup-parent was "pt-builds.slice/b-<n>" (outside systemd's slice).
const legacyBuildCgroup = "pt-builds.slice"

// buildLeafTime parses a leaf name podmanCgroupParentArgs or rootlessBuildCgroup
// made, b-<unix nanos>-<seq> or r-<unix nanos>-<seq>.
func buildLeafTime(name string) (time.Time, bool) {
	if !strings.HasPrefix(name, "b-") && !strings.HasPrefix(name, "r-") {
		return time.Time{}, false
	}
	parts := strings.Split(name[2:], "-")
	if len(parts) != 2 {
		return time.Time{}, false
	}
	ns, err := strconv.ParseInt(parts[0], 10, 64)
	if err != nil || ns <= 0 {
		return time.Time{}, false
	}
	if _, err := strconv.ParseUint(parts[1], 10, 64); err != nil {
		return time.Time{}, false
	}
	return time.Unix(0, ns), true
}

// reapBuildScratch removes build-tmp/* entries older than the grace window. These
// are only ever created by template-from-docker.sh's mktemp; a live build's dir has
// a fresh mtime and is skipped. On SIGKILL the script's EXIT trap doesn't run and
// the dir leaks — this is the backstop.
//
// A dir leaked that way can still hold the build's chroot mounts: /proc, /sys and
// a bind of the HOST'S /dev at <dir>/rfs/dev (scripts from before the chroot ran
// in a mount namespace of its own leave them in the host's). os.RemoveAll walked
// into that bind and unlinked every device node the host had (prod node-4,
// 2026-10-21, see nocross.go), then failed EBUSY on the mount point, kept the dir,
// and did it again every hour. So: detach whatever is mounted under the dir (it
// is the debris of a build that died hours ago), refuse the dir if anything is
// still mounted there, and delete with removeAllNoCross, which cannot descend
// into another filesystem even if a mount appears after the check.
func reapBuildScratch() {
	reapStaleScratch(buildScratchDir(), func(os.DirEntry) bool { return true })
	// A Dockerfile, context or git build's own work dir (buildWorkDir) is not
	// under buildScratchDir: it is made in rootlessWorkRoot or TMPDIR, both /tmp
	// on prod, and only its build's defer removes it. A build killed with the
	// agent (a roll, a restart, an OOM kill) leaves it, context and all, on the
	// ROOT disk: prod 2026-11-16 held 32 of them on 4 of 7 EU hosts, 5.3 GB,
	// 172-203 MB each, the oldest from 2026-09-26. Only those names are swept
	// there; /tmp holds other programs' files.
	for _, root := range buildWorkRoots() {
		reapStaleScratch(root, isBuildWorkDir)
	}
}

// buildWorkPrefixes are the names buildWorkDir's callers give their work dirs
// (templates.go: aec-build-*, aec-ctx-*, aec-git-*).
var buildWorkPrefixes = []string{"aec-build-", "aec-ctx-", "aec-git-"}

// isBuildWorkDir: a directory itself (readdir's type: a symlink is not one)
// with one of those names.
func isBuildWorkDir(e os.DirEntry) bool {
	if !e.IsDir() {
		return false
	}
	for _, p := range buildWorkPrefixes {
		if strings.HasPrefix(e.Name(), p) {
			return true
		}
	}
	return false
}

// buildWorkRoots are the dirs buildWorkDir makes work dirs in: rootlessWorkRoot
// (rootless) and TMPDIR (rootful), once each.
func buildWorkRoots() []string {
	roots := []string{filepath.Clean(rootlessWorkRoot)}
	if t := filepath.Clean(os.TempDir()); t != roots[0] && t != filepath.Clean(buildScratchDir()) {
		roots = append(roots, t)
	}
	return roots
}

// reapStaleScratch removes every entry of root that match accepts and that has
// been idle past buildScratchGrace, detaching any mount a killed build left
// inside first. Fresh ones may belong to a live build and are left. The removal
// never follows a symlink (removeAllNoCross), which matters in a 1777 /tmp.
func reapStaleScratch(root string, match func(os.DirEntry) bool) {
	entries, err := os.ReadDir(root)
	if err != nil {
		return // dir may not exist yet — nothing to reap
	}
	freed := 0
	for _, e := range entries {
		if !match(e) {
			continue
		}
		p := filepath.Join(root, e.Name())
		fi, err := os.Stat(p)
		if err != nil {
			continue
		}
		if time.Since(fi.ModTime()) < buildScratchGrace {
			continue // possibly a live build — leave it
		}
		n, err := detachMountsUnder(p)
		if n > 0 {
			e := fmt.Errorf("detached %d mount(s) a killed build left under %s (its chroot /proc, /sys, /dev)", n, p)
			log.Printf("[build-gc] WARNING %v", e)
			captureErr(e, "build-gc", map[string]string{"host": hostID, "dir": p})
		}
		if err != nil {
			log.Printf("[build-gc] scratch reap %s: NOT removed, a mount may remain under it: %v", p, err)
			continue
		}
		if err := removeAllNoCross(p); err != nil {
			log.Printf("[build-gc] scratch reap %s: %v", p, err)
			continue
		}
		freed++
	}
	if freed > 0 {
		log.Printf("[build-gc] reaped %d leaked build-scratch dir(s) under %s", freed, root)
	}
}

// prunePodmanImages drops DANGLING images only — untagged intermediates left
// behind by a build. Called after every build (templates.go).
//
// It used to run `podman image prune -af`, which drops every image not backing a
// container, on the reasoning that "our build images are only needed for the
// duration of a single build, so keeping any past the build is pure waste".
// That reasoning misses the LAYER CACHE. `-af` also evicts the pulled base
// images and every cached layer, so the NEXT build re-pulls its base and redoes
// every step from scratch. Measured on prod: template.build_from_context p50
// 352.5s, p90 644.6s, max 2701.4s, with `[build-gc] pruned 51 unused podman
// image(s)` after each one — i.e. every build was a cold build, by construction.
//
// Dangling-only reclaims the genuine debris while leaving the cache that makes
// the next build fast. The aggressive sweep still exists, but it now runs only
// when the disk actually needs it (see gcBuildStore) — which is what the
// 2026-07-07 ENOSPC work was really protecting against.
func prunePodmanImages() { podmanImagePrune(false, false) }

// prunePodmanImagesAll is the aggressive reclaim: every image not backing a
// container, layer cache included. Disk space wins over build latency here, so
// this is reserved for real disk pressure.
func prunePodmanImagesAll() { podmanImagePrune(true, true) }

// Runs as root (the host-agent already sudo-shells podman for builds); if we're
// not root we prefix sudo. Bounded by a timeout so a wedged podman can't hang
// the GC loop.
// podmanPruneArgs builds the prune command. Split out so the -f vs -af choice is
// unit-testable: the difference between them is the whole layer cache, and
// getting it backwards silently turns every build into a cold build.
func podmanPruneArgs(aggressive, isRoot bool) []string {
	args := []string{"podman", "image", "prune", "-f"}
	if aggressive {
		args = []string{"podman", "image", "prune", "-af"}
	}
	if !isRoot {
		args = append([]string{"sudo"}, args...)
	}
	return args
}

// shouldEvictLayerCache decides whether the periodic GC takes the aggressive
// sweep. freePct < 0 means statfs failed — unknown is NOT pressure, so we keep
// the cache rather than destroying it on a bad reading.
func shouldEvictLayerCache(freePct int64) bool {
	return freePct >= 0 && freePct < buildCacheEvictPct
}

// tryAcquireAllBuildSlots takes every buildGate slot without blocking, or takes
// none. Holding all slots is what makes a prune mutually exclusive with builds:
// no build can run without a slot, and acquireBuildSlot's normal queueing covers
// the build that arrives while a prune holds them.
func tryAcquireAllBuildSlots() bool {
	for i := 0; i < cap(buildGate); i++ {
		select {
		case buildGate <- struct{}{}:
		default:
			// A build is in flight — hand back what we took and report busy.
			for ; i > 0; i-- {
				<-buildGate
			}
			return false
		}
	}
	return true
}

func releaseAllBuildSlots() {
	for i := 0; i < cap(buildGate); i++ {
		<-buildGate
	}
}

// podmanImagePrune prunes the rootful store and, with rootless builds on,
// pt-builder's store, each either dangling-only or of every unused image.
func podmanImagePrune(rootfulAll, rootlessAll bool) {
	if !tryAcquireAllBuildSlots() {
		// A dangling-image prune would delete an in-flight build's newest
		// intermediate layer (see the header comment). Skip; the last build to
		// finish — or the hourly GC on an idle host — reclaims the debris.
		log.Printf("[build-gc] image prune skipped — a build is in flight")
		return
	}
	defer releaseAllBuildSlots()
	if rootfulAll {
		reapStaleRootfulBuildContainers()
	}
	runPodmanPrune(podmanPruneArgs(rootfulAll, os.Geteuid() == 0), rootfulAll, "")
	// PT_BUILD_ROOTLESS=1 builds commit to pt-builder's own store (build_rootless.go).
	if buildRootless() {
		if l, err := rootlessLauncher(); err == nil {
			runPodmanPrune(rootlessPruneArgs(l, rootlessAll, os.Geteuid() == 0), rootlessAll, "rootless ")
		}
	}
}

func runPodmanPrune(args []string, aggressive bool, store string) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	// stdout only for the count: a rootless podman warns on stderr when it
	// starts its pause process, and a warning is not a pruned image.
	var stderr strings.Builder
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		log.Printf("[build-gc] %spodman image prune failed (retries next cycle): %v — %s", store, err, strings.TrimSpace(stderr.String()+string(out)))
		return
	}
	// prune prints one image ID per reclaimed image; count non-empty lines.
	n := 0
	for _, ln := range strings.Split(strings.TrimSpace(string(out)), "\n") {
		if strings.TrimSpace(ln) != "" {
			n++
		}
	}
	if n > 0 {
		mode := "dangling"
		if aggressive {
			mode = "ALL (disk pressure)"
		}
		log.Printf("[build-gc] pruned %d unused %spodman image(s) [%s]", n, store, mode)
	}
}

// buildDiskLowWaterPct is the free-space floor for the build/data disk. Below this
// we log a LOUD warning every GC cycle so the operator (and log-based alerting) sees
// it BEFORE a build ENOSPCs — the whole point of the 2026-07-07 fix. 10% of a 6.8 TB
// data disk is ~680 GB, far more than the largest single build needs; the warning is
// an early smoke alarm, not a hard stop (the pre-build capacity guard in
// template-from-docker.sh is the hard stop that fails a specific build cleanly).
const buildDiskLowWaterPct = 10

// dataDiskFreePct returns free space on the data disk as a percentage, or -1
// when it cannot be determined (in which case callers must NOT act as if the
// disk were full — an unreadable statfs is not evidence of pressure).
func dataDiskFreePct() int64 {
	return freePctOf(dataRoot)
}

// layerCacheFreePct measures the filesystem that actually holds podman's image
// store, which is NOT necessarily the data root.
//
// PROD 2026-08-11. ams-1 was provisioned with
// graphroot=/var/platinum/data/podman-storage on the 6.8 TB XFS data volume.
// ams-2 and ams-3 kept podman's DEFAULT /var/lib/containers/storage — on the
// 98 GB ext4 OS root. Nobody noticed, because the guard that is supposed to
// release the layer cache measured dataRoot:
//
//	ams-2   /            99% USED, 1.7 GB free, 1401 images, 85 GB reclaimable
//	        dataRoot     64% FREE  ->  shouldEvictLayerCache() said "plenty"
//
// So the aggressive sweep had never once run, on either host, ever. The
// scheduler's own disk gate reads the same data-root metric and believed ams-2
// had 4,424 GB free. A full OS root is how a node is lost outright: systemd
// cannot write, sshd cannot fork. The next Kortix image (5.47 GB) would not
// have fit in 1.7 GB.
//
// A guard must measure the thing it is protecting. Statfs the graphroot, so a
// host with this drift defends itself regardless of how it was provisioned —
// and so does any future host whose storage lands somewhere unexpected.
//
// Falls back to dataRoot when the graphroot cannot be resolved: on a correctly
// provisioned host they are the same filesystem, so the behaviour is unchanged.
func layerCacheFreePct() int64 {
	if root := podmanGraphRoot(); root != "" {
		if pct := freePctOf(root); pct >= 0 {
			return pct
		}
	}
	return freePctOf(dataRoot)
}

// podmanGraphRoot resolves podman's image store. Prefers the running config
// over any assumption about where it "should" be — the whole point is that the
// assumption was wrong on two of three prod hosts.
func podmanGraphRoot() string {
	out, err := exec.Command("podman", "info", "--format", "{{.Store.GraphRoot}}").Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// dataDiskGiB reports the data disk's free and total capacity in GiB.
//
// Deliberately measured from the same statfs the eviction gates use rather
// than from anything the scheduler believes it handed out. ok=false means "we
// could not measure it", and the control plane treats it as absent telemetry.
func dataDiskGiB() (freeGiB int64, totalGiB int64, ok bool) {
	// Bavail, not Bfree: reserved-for-root blocks are not capacity we may hand
	// to a guest. Min over the loop image's host filesystem too (realdisk.go).
	total, avail, ok := dataDiskReal()
	if !ok {
		return 0, 0, false
	}
	const giB = 1 << 30
	return avail / giB, total / giB, true
}

func freePctOf(path string) int64 {
	var st syscall.Statfs_t
	if err := syscall.Statfs(path, &st); err != nil {
		return -1
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	avail := int64(st.Bavail) * int64(st.Bsize)
	if total <= 0 {
		return -1
	}
	return avail * 100 / total
}

// buildCacheEvictPct is where keeping the podman layer cache stops being worth
// it. Comfortably above buildDiskLowWaterPct (10%) so the cache is released
// BEFORE the ENOSPC smoke alarm, not after it.
const buildCacheEvictPct = 20

// rootfulCacheYieldPct: with rootless builds on (PT_BUILD_ROOTLESS=1), the
// rootful store holds only from-image pulls and the Dockerfile outputs of
// before the switch, so it gives way at the stop-snapshot lifetime line (its
// hysteresis target, as the volume cache does), before stopped sandboxes lose
// their local memory images. Prod .126 2026-10-31: 10,614 rootful images,
// 615.6 GB, 100% unused, on a data disk at 74% while the stop-snapshot sweep
// evicted pushed images at the 15 min floor; pruning them took the disk to 65%.
// A from-image build after this re-pulls its base; a resume of an evicted
// memory image costs 1.5-7 s. The rootless store keeps buildCacheEvictPct.
const rootfulCacheYieldPct = 100 - (stopSnapLongTTLMaxDiskPct - stopSnapLineHysteresisPct)

// shouldYieldRootfulCache: the data disk has reached the stop-snapshot line's
// hysteresis target. Unknown free space (-1) is not pressure.
func shouldYieldRootfulCache(freePct int64) bool {
	return freePct >= 0 && freePct < rootfulCacheYieldPct
}

// checkBuildDiskHeadroom logs a warning if the filesystem holding the build scratch
// (== the data disk, since PT_BUILD_TMP lives under dataRoot) drops below the
// low-water mark. Called from the hourly GC loop.
func checkBuildDiskHeadroom() {
	// Stat the data root (the build scratch parent lives under it). Statfs on the
	// parent is fine even if build-tmp/ doesn't exist yet.
	total, avail, ok := dataDiskReal()
	if !ok {
		return
	}
	freePct := avail * 100 / total
	if freePct < buildDiskLowWaterPct {
		log.Printf("[build-gc] WARNING: build disk %s low on space — %d%% free (%d GiB of %d GiB). Builds may fail the capacity guard. Reap deprecated/failed templates + prune podman images or grow the disk.",
			dataRoot, freePct, avail>>30, total>>30)
	}
}

// staleBuildContainerAge: a buildah working container older than this belongs
// to no build. No build outlives buildWallCeiling, and the reap runs only while
// it holds every build slot.
const staleBuildContainerAge = 2 * buildWallCeiling

// staleBuildContainerArgs lists the rootful store's external (buildah) working
// containers older than staleBuildContainerAge. podman ps hides them without
// --external.
func staleBuildContainerArgs(isRoot bool) []string {
	args := []string{"podman", "ps", "-a", "--external", "-q", "--filter", "until=" + staleBuildContainerAge.String()}
	if !isRoot {
		args = append([]string{"sudo"}, args...)
	}
	return args
}

// staleBuildContainerRmArgs removes them from storage, unmounting each one's
// own overlay: a killed build leaves its working container mounted, and
// "podman rm --storage" refuses a mounted one without --force.
func staleBuildContainerRmArgs(isRoot bool, ids []string) []string {
	args := append([]string{"podman", "rm", "--storage", "--force"}, ids...)
	if !isRoot {
		args = append([]string{"sudo"}, args...)
	}
	return args
}

// reapStaleRootfulBuildContainers removes the working containers killed or
// failed rootful builds left behind. Every image under one counts as in use,
// so "prune -af" alone could not reclaim them. Prod .125 2026-10-31: 482 such
// containers, 2-8 days old, every one still mounted, held 190 images (60 GB)
// after the prune. The caller holds every build slot.
func reapStaleRootfulBuildContainers() int {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	isRoot := os.Geteuid() == 0
	list := staleBuildContainerArgs(isRoot)
	out, err := exec.CommandContext(ctx, list[0], list[1:]...).Output()
	if err != nil {
		log.Printf("[build-gc] listing stale build containers failed (retries next cycle): %v", err)
		return 0
	}
	ids := strings.Fields(string(out))
	if len(ids) == 0 {
		return 0
	}
	rm := staleBuildContainerRmArgs(isRoot, ids)
	if out, err := exec.CommandContext(ctx, rm[0], rm[1:]...).CombinedOutput(); err != nil {
		log.Printf("[build-gc] removing %d stale build container(s) failed (retries next cycle): %v — %s", len(ids), err, strings.TrimSpace(string(out)))
		return 0
	}
	log.Printf("[build-gc] removed %d stale build container(s) older than %s", len(ids), staleBuildContainerAge)
	return len(ids)
}
