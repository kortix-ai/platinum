package main

// Disk self-heal: make DELETES free disk PROMPTLY, and make a filling disk
// self-heal, so the 2026-07-21 ENOSPC incident (200 templates + 743 sandboxes
// deleted freed ~0 for hours until a manual 4.2 TB force-reap) can NEVER recur.
//
// Two mechanisms live here:
//
//  1. evictDeprecatedTemplateRootfs — DELETE-AWARE template eviction. The 72h
//     idle evictor (sweepUnusedTemplateRootfs in reaper.go) is time-gated, so a
//     template the CP deprecated/deleted lingered up to 3 days. This evicts a
//     template's rootfs.ext4 the moment the CP's live-set stops advertising it —
//     no idle wait — while keeping the EXACT SAME S3-backed safety guard the idle
//     evictor uses (only delete a rootfs provably re-materializable from S3).
//
//  2. reclaimUnderDiskPressure — the SAFETY VALVE. A short-interval check that,
//     whenever host disk-used crosses a hardcoded high-water mark, runs an
//     AGGRESSIVE reclaim NOW in the correct order (deleted-sandbox dirs → orphan
//     template rootfs → cas-gc) so freed dirs orphan their chunks and cas-gc then
//     physically reclaims them. This guarantees the disk cannot STAY full after
//     bulk deletes: it self-heals within a couple minutes instead of a day.
//
// Both are fail-safe: they only ever delete data the CP authoritatively confirms
// is gone AND that is provably re-materializable from S3. On any ambiguity they
// skip and log. No new env knobs — the one threshold is hardcoded inline.

import (
	"errors"
	"fmt"
	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

// diskPressureHighWaterPct is the used-% of the data disk at or above which the
// aggressive reclaim fires. Hardcoded (project rule: no slop env knobs). 85%
// leaves real headroom on a multi-TB disk (hundreds of GB) — enough for in-flight
// materializes/archives/builds while the reclaim runs — yet trips well before the
// disk actually fills. The 2026-07-21 incident sat pinned near 100% for hours;
// this guarantees we start clawing back space at 85% and keep clawing every cycle
// until we're back under it.
const diskPressureHighWaterPct = 85

// dataDiskUsedPct returns the used percentage of the filesystem backing dataRoot
// (0 and false if statfs fails — caller treats an unknown disk as "not pressured"
// so a transient statfs error can never trigger an aggressive delete). Used =
// (total - available)/total, using Bavail (space usable by an unprivileged
// writer) to match what actually ENOSPCs a materialize/archive.
func dataDiskUsedPct() (int, bool) { return dataDiskUsage() }

// dataDiskUsage is dataDiskUsedPct's reading of the disk. A variable so a test
// decides the fill level instead of inheriting its runner's: the "no-op below
// the mark" test failed every run on a CI runner whose /tmp was 85% full.
var dataDiskUsage = statDataDiskUsedPct

func statDataDiskUsedPct() (int, bool) {
	total, avail, ok := dataDiskReal()
	if !ok {
		return 0, false
	}
	used := total - avail
	if used < 0 {
		used = 0
	}
	return int(used * 100 / total), true
}

// The headroom floor under running guests is the data-disk reserve
// (disk_reserve.go): backups, cache writes, stop snapshots and upload staging
// all stop adding bytes once taking them would leave less than it free.
//
// Why a floor at all (prod node-6, 2026-09-16/17): the data disk reached 100%
// while guests were writing. Cloud Hypervisor failed their writes with
// StorageFull, one guest's ext4 lost metadata writes, and from then on every
// backup of it was refused by the frozen-capture integrity gate, which e2fsck
// cannot heal because it only repairs the throwaway clone. The disk-full state
// turned into a sandbox that can never be backed up again.

// dataDiskHeadroomDeferralPrefix starts every backup refused for headroom. The
// control plane mirrors it (isDataDiskHeadroomDeferral in apps/api/src/
// buildRetry.ts) to file the failure at warn; keep the two byte-identical.
const dataDiskHeadroomDeferralPrefix = "backup deferred (data disk headroom below floor): "

// isDataDiskHeadroomDeferral reports a backup deferred for data-disk headroom.
// It is severity-only: the command still fails and is still logged, but it does
// not page. A host parked at the floor would otherwise raise an Error per
// attempt (3 per chain, one chain per reconciler cycle per due sandbox), while
// the condition itself is already covered by the CP's 90% cordon, the 92% disk
// page and, after 6h, backup_stale carrying this reason.
func isDataDiskHeadroomDeferral(op, errMsg string) bool {
	return op == "sandbox.backup" && strings.HasPrefix(errMsg, dataDiskHeadroomDeferralPrefix)
}

var errDataDiskHeadroom = errors.New("data disk headroom below floor")

// dataDiskHeadroomShortfall returns how many bytes short of the reserve the
// data disk would be after writing needBytes (0 when the write fits).
func dataDiskHeadroomShortfall(availBytes, totalBytes, needBytes int64) int64 {
	floor := dataDiskReserveBytes(totalBytes)
	short := floor - (availBytes - needBytes)
	if short < 0 {
		return 0
	}
	return short
}

var dataDiskHeadroomStatfsLogOnce sync.Once

// dataDiskHeadroomErr refuses a write of needBytes onto the data disk when it
// would leave less than the data-disk reserve free. Measured exactly like
// dataDiskUsedPct (Bavail: what actually ENOSPCs). An unreadable statfs allows
// the write: an unknown disk is not evidence of pressure, and refusing every
// backup on a statfs hiccup would be a worse outage than the one this prevents.
func dataDiskHeadroomErr(needBytes int64, what string) error {
	total, avail, ok := dataDiskReal()
	if !ok {
		dataDiskHeadroomStatfsLogOnce.Do(func() {
			log.Printf("[disk-headroom] statfs %s failed — headroom floor not enforced while unreadable", dataRoot)
		})
		return nil
	}
	if dataDiskHeadroomShortfall(avail, total, needBytes) == 0 {
		return nil
	}
	const gib = 1 << 30
	return fmt.Errorf("%s%s: %d GiB free, %d MiB needed, reserve %d GiB of %d GiB — not adding bytes under running guests: %w",
		dataDiskHeadroomDeferralPrefix, what, avail/gib, needBytes/(1<<20),
		dataDiskReserveBytes(total)/gib, total/gib, errDataDiskHeadroom)
}

// dataDiskBelowHeadroom reports whether the data disk already sits under the
// floor. Cheap (one statfs), so callers may ask per chunk.
func dataDiskBelowHeadroom() bool { return dataDiskHeadroomErr(0, "") != nil }

// Optional prefetch must yield before the 85% reclaim valve, not only at the
// 95% emergency write floor. On 2026-09-27 ams-3 reclaimed 1.44 TiB and then
// warmed new snapshot generations straight back toward pressure. Hysteresis
// avoids oscillating on every chunk at the boundary. Foreground materialization
// and durability work do not use this gate. The warmer calls it serially.
type warmerDiskGate struct{ paused bool }

func (g *warmerDiskGate) update(usedPct int, known bool) bool {
	if !known {
		return true // optional cache writes can wait for an authoritative reading
	}
	if usedPct >= 80 {
		g.paused = true
	} else if usedPct <= 75 {
		g.paused = false
	}
	return g.paused
}

func (g *warmerDiskGate) throttle() bool {
	before := g.paused
	paused := g.update(dataDiskUsedPct())
	if before != g.paused {
		log.Printf("[cas-warmer] disk-pressure pause=%t (pause at 80%%, resume at 75%%)", paused)
	}
	return paused
}

// allocatedBytes is the space a file actually occupies (st_blocks, 512-byte
// units), which for a sparse rootfs is far below its apparent size. Falls back
// to the apparent size when st_blocks is unavailable, and 0 when unreadable.
func allocatedBytes(path string) int64 {
	fi, err := os.Stat(path)
	if err != nil {
		return 0
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return st.Blocks * 512
	}
	return fi.Size()
}

// liveTemplateManifestSet returns a COPY of the CP-advertised live template
// manifest set (dir name → S3 manifest key). Membership is the delete-aware
// signal: the CP populates templateManifests ONLY for templates that are
// state='ready' AND S3-backed (see apps/api/src/api/hosts.ts). A template dir on
// disk whose name is ABSENT from this set is deprecated / mid-delete / not-ready
// — i.e. NOT live — and is an eviction candidate (subject to the S3-backed proof
// below). The bool is false when the CP hasn't sent a set yet (or it's empty):
// the delete-aware evictor then does NOTHING, because an empty live-set would
// otherwise make every template look deprecated. This is the fail-closed guard.
func liveTemplateManifestSet() (map[string]string, bool) {
	evictStateMu.RLock()
	m := templateManifest
	evictStateMu.RUnlock()
	if len(m) == 0 {
		return nil, false
	}
	cp := make(map[string]string, len(m))
	for k, v := range m {
		cp[k] = v
	}
	return cp, true
}

// evictDeprecatedTemplateRootfs deletes templates/<name>/rootfs.ext4 for every
// template dir whose name is ABSENT from the CP's live manifest set — bypassing
// the 72h idle window that sweepUnusedTemplateRootfs enforces. It returns the
// number of rootfs files freed.
//
// SAFETY — three independent guards, ALL must hold before a delete:
//
//  1. Fail-closed live-set. If the CP hasn't advertised a live set yet
//     (liveTemplateManifestSet → ok=false), evict NOTHING. An empty set can
//     never be read as "everything is deprecated".
//
//  2. S3-backed proof. We only delete a rootfs we can prove is re-materializable
//     from S3: the .manifest-etag sidecar (written by the CAS materializer AFTER
//     a successful download). For a deprecated template — absent from the live
//     set by definition — the sidecar is the ONLY admissible proof (there is no
//     live manifest key to HEAD). No sidecar ⇒ we can't prove S3-backing ⇒ SKIP
//     and log. This is the same invariant the idle evictor keeps; it can never be
//     refactored away without failing disk_reclaim_test.go.
//
//  3. Not referenced by a live/local VM. A running/stopped VM keeps its OWN
//     reflinked copy at vms/<sbx>/rootfs.ext4 — it never reads
//     templates/<name>/rootfs.ext4 directly — so evicting the template rootfs
//     cannot break a live sandbox. We additionally skip any template touched in
//     the last hour (a materialize the live-set simply hasn't caught up to yet),
//     mirroring the idle evictor's recent-use guard, so an in-flight cold spawn
//     is never raced. The cas-chunks are left intact, so the very next spawn that
//     needs the template re-stitches its rootfs in ~100 ms.
func evictDeprecatedTemplateRootfs() int {
	live, ok := liveTemplateManifestSet()
	if !ok {
		return 0 // fail-closed: no authoritative live-set → evict nothing
	}
	templatesDir := filepath.Join(dataRoot, "templates")
	entries, err := os.ReadDir(templatesDir)
	if err != nil {
		return 0
	}
	// A rootfs touched in the last hour is treated as in-use (in-flight cold
	// spawn / just-materialized), same guard the idle evictor uses.
	recentCutoff := time.Now().Add(-1 * time.Hour)
	evicted := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		name := e.Name()
		if name == "_kernel" || name == "." || name == ".." ||
			strings.ContainsAny(name, "/") || strings.Contains(name, "..") {
			continue // never touch the kernel dir or anything path-suspicious
		}
		if _, isLive := live[name]; isLive {
			continue // CP advertises it as live+ready → keep
		}
		rootfsPath := filepath.Join(templatesDir, name, "rootfs.ext4")
		fi, err := os.Stat(rootfsPath)
		if err != nil {
			continue // no rootfs to reclaim (already evicted / partial dir)
		}
		// Recent-use guard: skip if touched within the last hour (atime, falling
		// back to mtime on noatime mounts) — an in-flight materialize the live-set
		// hasn't caught up to yet.
		lastTouchedNs := fi.ModTime().UnixNano()
		if st, sok := fi.Sys().(*syscall.Stat_t); sok && st.Atim.Nano() != 0 {
			lastTouchedNs = st.Atim.Nano()
		}
		if time.Unix(0, lastTouchedNs).After(recentCutoff) {
			continue
		}
		// S3-backed proof (guard #2). For a deprecated template the sidecar is the
		// ONLY admissible proof — there's no live manifest key to HEAD. No sidecar
		// ⇒ can't prove re-materializable ⇒ keep it (fail-safe) and log once.
		if _, sErr := os.Stat(rootfsPath + ".manifest-etag"); sErr != nil {
			log.Printf("[template-evict] %s deprecated (absent from live-set) but no .manifest-etag sidecar → keeping (can't prove S3-backed)", name)
			continue
		}
		if err := os.Remove(rootfsPath); err != nil {
			log.Printf("[template-evict] %s: deprecated-evict remove failed: %v", name, err)
			continue
		}
		_ = os.Remove(rootfsPath + ".manifest-etag")
		cas.RemoveTemplateSeed(rootfsPath)
		removeTemplateVariants(rootfsPath) // template_pregrow.go
		evicted++
		log.Printf("[template-evict] %s DEPRECATED (absent from CP live-set) → rootfs.ext4 removed immediately (chunks kept for re-materialize)", name)
	}
	if evicted > 0 {
		log.Printf("[template-evict] delete-aware sweep freed %d deprecated template rootfs file(s)", evicted)
	}
	return evicted
}

// diskReclaimMu guards reclaimUnderDiskPressure so overlapping ticks can't
// double-run the aggressive path (and race the same deletes). TryLock: a second
// caller returns immediately rather than piling on — exactly the behaviour casGC
// already uses for the same reason.
var diskReclaimMu sync.Mutex

// reclaimUnderDiskPressure is the safety valve. When the data disk is at/over the
// high-water mark it runs the FULL reclaim NOW, in the order that maximises freed
// bytes:
//
//  1. snapshotOrphanSweep — reap deleted-sandbox snapshots/<id> dirs (CP-confirmed
//     gone; multi-GB each). Runs FIRST so its blobs, and any CAS chunks they
//     pinned, are already gone before cas-gc walks.
//  2. evictDeprecatedTemplateRootfs — drop every not-live template rootfs (per the
//     delete-aware evictor above), orphaning their chunks.
//  3. casGC(false) — physically reclaim every now-orphaned local chunk. Runs LAST
//     so it sees the maximal orphan set produced by steps 1–2.
//
// This DIRS-FIRST-THEN-CAS ordering is what makes the disk actually shrink: the
// big blobs (snapshot dirs, template rootfs) free immediately, and cas-gc then
// reclaims the chunks they de-referenced in the same pass — instead of waiting up
// to 24h for the next daily cas-gc.
//
// It is idempotent (each step is), guarded so it never runs concurrently with a
// normal cas-gc (casGC's own casGCMu), and it does NOT run continuously: it only
// acts while over the mark, and every step is a no-op once there's nothing left
// to reclaim. Below the mark it returns immediately.
//
// It NEVER deletes live data: snapshotOrphanSweep is CP-authoritative + fail-
// closed, evictDeprecatedTemplateRootfs requires the S3-backed proof, and casGC
// is fail-closed on any incomplete manifest union.
func reclaimUnderDiskPressure() {
	usedPct, ok := dataDiskUsedPct()
	if !ok || usedPct < diskPressureHighWaterPct {
		return // unknown disk (fail-safe: no aggressive delete) or under the mark
	}
	if !diskReclaimMu.TryLock() {
		return // a reclaim is already running — don't pile on
	}
	defer diskReclaimMu.Unlock()
	// Re-check under the lock: a reclaim that just finished may have already
	// dropped us below the mark, so we don't run a redundant aggressive pass.
	if usedPct, ok = dataDiskUsedPct(); !ok || usedPct < diskPressureHighWaterPct {
		return
	}
	log.Printf("[disk-reclaim] data disk at %d%% (>= %d%% high-water) — running aggressive reclaim NOW", usedPct, diskPressureHighWaterPct)

	// 0) FIRST, before templates and chunks: pushed memory images of stopped
	//    sandboxes. They are the bulk of a full disk on this fleet, they are
	//    already in S3, and unlike the chunk cache nothing re-pulls them until a
	//    user resumes that box. See stopsnap_evict.go for the 2026-09-15 numbers.
	if n, freed := evictPushedStopSnaps(stopSnapPressureAge, "disk pressure"); n > 0 {
		log.Printf("[disk-reclaim] pushed stop-snap eviction freed %d MiB logical across %d sandbox(es)", freed>>20, n)
	}
	sweepOrphanSnapStaging()

	// 1) Deleted-sandbox snapshot dirs first (CP-confirmed gone; frees big blobs
	//    AND de-references their chunks before cas-gc walks). The jaildir side
	//    (vms/<id>) is already reaped promptly by the heartbeat reapDisk path; this
	//    covers the snapshots/<id> side, which is the multi-GB one.
	snapshotOrphanSweep()

	// 2) Every not-live template rootfs (orphans their chunks for step 3).
	freedTpls := evictDeprecatedTemplateRootfs()

	// 3) Physically reclaim orphaned chunks NOW (guarded by casGC's own mutex).
	//    Fail-closed inside casGC. Steps 1-3 free only what nothing references,
	//    so they cost no cache hits and run before any cache is touched.
	if s3Client != nil {
		if err := casGC(false); err != nil {
			log.Printf("[disk-reclaim] under-pressure casGC failed (retries next cycle): %v", err)
		}
	} else {
		log.Printf("[disk-reclaim] S3 not configured — skipping casGC (chunks can't be safely GC'd without the live manifest set)")
	}

	// 3a) Warm images of user snapshots (snapshot_warm.go), oldest first, down
	//     to diskPressureTargetPct: a cache of a cold boot, needed by nothing
	//     but a faster create from its snapshot. After the steps above, which
	//     free only garbage (a disk they bring back under the mark keeps every
	//     image); before scratch disks and the caches every sandbox reads. Step
	//     0's pushed stop-snaps still go first, as before this step existed:
	//     they are the bulk of a full disk, and their order is not this one's
	//     to change.
	if usedPct, ok := dataDiskUsedPct(); ok && usedPct >= diskPressureHighWaterPct {
		evictWarmImagesUnderPressure()
	}

	// 3b) Stopped sandboxes' scratch disks, oldest stop first (scratch_disk.go):
	//     rebuildable by definition, and nothing reads them until their box
	//     starts again. Before the caches, which every sandbox on the host reads.
	if usedPct, ok := dataDiskUsedPct(); ok && usedPct >= diskPressureHighWaterPct {
		if n, freed := evictScratchUnderPressure(); n > 0 {
			log.Printf("[disk-reclaim] scratch eviction freed %d MiB across %d stopped sandbox(es)", freed>>20, n)
		}
	}

	// 4) Still over the mark? Give up cache, but only as much as it takes to
	//    get back to diskPressureTargetPct: the volume block cache first, then
	//    the coldest chunks, so sandbox lifecycle keeps its working set longest.
	//    Liveness-driven steps
	//    can be starved (2026-08-03: archived sandboxes pinned 1.93 TiB of
	//    referenced chunks), eviction cannot: both caches are re-fetchable, so
	//    the worst case is a slower next read, never data loss. See
	//    cache_evict.go.
	if usedPct, ok := dataDiskUsedPct(); ok && usedPct >= diskPressureHighWaterPct {
		evictCachesUnderPressure()
	}

	// On a loop-backed data root none of the above reaches the disk under the
	// image until it is trimmed (datadisk_trim.go).
	kickDataRootTrim("disk-reclaim")

	if after, ok := dataDiskUsedPct(); ok {
		log.Printf("[disk-reclaim] aggressive reclaim done: freed %d deprecated template rootfs; disk now at %d%%", freedTpls, after)
	}
}
