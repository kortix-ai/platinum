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
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/cas"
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
func dataDiskUsedPct() (int, bool) {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		return 0, false
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	if total <= 0 {
		return 0, false
	}
	avail := int64(st.Bavail) * int64(st.Bsize)
	used := total - avail
	if used < 0 {
		used = 0
	}
	return int(used * 100 / total), true
}

// dataDiskHeadroomPct is the share of the data disk kept free under running
// guests. Hardcoded (project rule: no env knobs). It is the last line after 80%
// CP archive, 85% host reclaim, 90% CP cordon and 92% page: the host itself
// stops ADDING bytes (backup staging, cas-warmer prefetch) once taking them
// would leave less than this free.
//
// Why a floor at all (prod node-6, 2026-09-16/17): the data disk reached 100%
// while guests were writing. Cloud Hypervisor failed their writes with
// StorageFull, one guest's ext4 lost metadata writes, and from then on every
// backup of it was refused by the frozen-capture integrity gate, which e2fsck
// cannot heal because it only repairs the throwaway clone. The disk-full state
// turned into a sandbox that can never be backed up again. The 5% is the room
// guest copy-on-write writes need; nothing the host can defer should take it.
const dataDiskHeadroomPct = 5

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

// dataDiskHeadroomShortfall returns how many bytes short of the floor the data
// disk would be after writing needBytes (0 when the write fits).
func dataDiskHeadroomShortfall(availBytes, totalBytes, needBytes int64) int64 {
	floor := totalBytes * dataDiskHeadroomPct / 100
	short := floor - (availBytes - needBytes)
	if short < 0 {
		return 0
	}
	return short
}

var dataDiskHeadroomStatfsLogOnce sync.Once

// dataDiskHeadroomErr refuses a write of needBytes onto the data disk when it
// would leave less than dataDiskHeadroomPct free. Measured exactly like
// dataDiskUsedPct (Bavail: what actually ENOSPCs). An unreadable statfs allows
// the write: an unknown disk is not evidence of pressure, and refusing every
// backup on a statfs hiccup would be a worse outage than the one this prevents.
func dataDiskHeadroomErr(needBytes int64, what string) error {
	var st syscall.Statfs_t
	if err := syscall.Statfs(dataRoot, &st); err != nil {
		dataDiskHeadroomStatfsLogOnce.Do(func() {
			log.Printf("[disk-headroom] statfs %s: %v — headroom floor not enforced while unreadable", dataRoot, err)
		})
		return nil
	}
	total := int64(st.Blocks) * int64(st.Bsize)
	if total <= 0 {
		return nil
	}
	avail := int64(st.Bavail) * int64(st.Bsize)
	if dataDiskHeadroomShortfall(avail, total, needBytes) == 0 {
		return nil
	}
	const gib = 1 << 30
	return fmt.Errorf("%s%s: %d GiB free, %d MiB needed, floor %d%% = %d GiB of %d GiB — not adding bytes under running guests: %w",
		dataDiskHeadroomDeferralPrefix, what, avail/gib, needBytes/(1<<20), dataDiskHeadroomPct,
		total*dataDiskHeadroomPct/100/gib, total/gib, errDataDiskHeadroom)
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
	// 0.5) The volume block cache (vol-blocks/) is a true per-block LRU, every
	//      block of it is in S3, and it refills lazily on the next read, so half
	//      of it goes before any template or chunk. Never vold's overlays: those
	//      hold uncommitted data.
	if freed := volEvictL1UnderPressure(); freed > 0 {
		log.Printf("[disk-reclaim] volume block cache eviction freed %d MiB", freed>>20)
	}
	if now, ok := dataDiskUsedPct(); ok && now < diskPressureHighWaterPct {
		log.Printf("[disk-reclaim] disk at %d%% after stop-snap and volume-cache eviction — chunk cache and templates left alone", now)
		return
	}

	// 1) Deleted-sandbox snapshot dirs first (CP-confirmed gone; frees big blobs
	//    AND de-references their chunks before cas-gc walks). The jaildir side
	//    (vms/<id>) is already reaped promptly by the heartbeat reapDisk path; this
	//    covers the snapshots/<id> side, which is the multi-GB one.
	snapshotOrphanSweep()

	// 2) Every not-live template rootfs (orphans their chunks for step 3).
	freedTpls := evictDeprecatedTemplateRootfs()

	// 3) Physically reclaim orphaned chunks NOW (guarded by casGC's own mutex).
	//    This is the only step that frees the cas-chunks store, which was the bulk
	//    of the 4.2 TB in the incident. Fail-closed inside casGC.
	if s3Client != nil {
		if err := casGC(false); err != nil {
			log.Printf("[disk-reclaim] under-pressure casGC failed (retries next cycle): %v", err)
		}
	} else {
		log.Printf("[disk-reclaim] S3 not configured — skipping casGC (chunks can't be safely GC'd without the live manifest set)")
	}

	// 4) Still over the mark? Evict the COLDEST chunks by age, whether or not a
	//    manifest still references them.
	//
	//    Steps 1-3 are all liveness-driven: they free only what nothing points
	//    at. That makes the whole valve starvable, and on 2026-08-03 it was —
	//    prod node-1 sat at 82% with steps 1+2 finding nothing and cas-gc able
	//    to reclaim 15 GiB of a 3.6 TiB store, because archived sandboxes still
	//    pinned 1.93 TiB of chunks. Every byte was "referenced", so the valve
	//    would have fired at 85% and freed nothing while the disk climbed to
	//    ENOSPC.
	//
	//    That specific pin is fixed (pinLocal, gc.go), but the shape recurs
	//    whenever some future policy references more than it should. Age-based
	//    eviction cannot be starved that way, and it is safe for exactly the
	//    reason the pinLocal fix is: this dir is a CACHE. materialize.go —
	//    "correctness comes from S3" — and fetchChunk re-pulls on a miss, so the
	//    worst case is a slower next materialize, never data loss. This is the
	//    property that makes the local store BOUNDED rather than merely tidy.
	if usedPct, ok := dataDiskUsedPct(); ok && usedPct >= diskPressureHighWaterPct {
		if freed := evictColdChunks(); freed > 0 {
			log.Printf("[disk-reclaim] cold-chunk eviction freed %d MiB", freed>>20)
		}
	}

	if after, ok := dataDiskUsedPct(); ok {
		log.Printf("[disk-reclaim] aggressive reclaim done: freed %d deprecated template rootfs; disk now at %d%%", freedTpls, after)
	}
}

// diskPressureLowWaterPct is where cold-chunk eviction stops. The gap below the
// high-water mark keeps the emergency from re-arming on the next tick and
// thrashing the cache.
const diskPressureLowWaterPct = 78

// coldChunkAgeLadder is walked mildest-first, so eviction gives up the least
// useful chunks it can and stops as soon as the disk is back under the low-water
// mark. A chunk younger than the last rung is never evicted here — that window
// covers in-flight materializes and just-uploaded archives.
var coldChunkAgeLadder = []time.Duration{
	30 * 24 * time.Hour,
	14 * 24 * time.Hour,
	7 * 24 * time.Hour,
	3 * 24 * time.Hour,
	24 * time.Hour,
}

// evictColdChunks drops local chunks not touched within a ladder of ages until
// the disk is back under diskPressureLowWaterPct. Returns bytes freed.
//
// AGE HERE IS WRITE-AGE, NOT USE-AGE, AND ON THIS FLEET IT ALWAYS WILL BE.
//
// The code below prefers atime and falls back to mtime. That reads like an LRU.
// It is not one, and the docblock used to say the fallback was merely "a weaker
// signal than real use". Measured on prod 2026-08-18, node-1:
//
//	/var/platinum/data mount options ......... noatime nodiratime (all 3 hosts)
//	sample chunk written 2026-06-20 .......... atime == mtime to the nanosecond
//	after reading the whole file ............. atime UNCHANGED
//	400 chunks sampled ....................... 400/400 atime == mtime exactly
//
// noatime does not zero atime, it just stops updating it — so the
// `st.Atim.Nano() != 0` guard below always passes and always yields the write
// time. The atime branch carries no information mtime does not.
//
// WHY THAT INVERTS THE INTENT FOR CHUNKS SPECIFICALLY. "Oldest-first" is a fine
// rule for template rootfs files, which is where this pattern came from. For CAS
// chunks it is backwards: a base-template chunk is written ONCE when the
// template is first materialized and then reflinked by every sandbox that ever
// spawns from it, so it is the OLDEST and gets evicted FIRST. A one-off
// per-sandbox delta chunk is the NEWEST and gets kept. The pass therefore drops
// the hot shared working set and retains cold garbage, and it only runs under
// disk pressure — exactly when re-fetching a 20 GiB base template from S3 is
// most expensive. p50 for that assembly is 11.03s inside a user's session (see
// templatePrewarm.ts, which exists to avoid precisely this).
//
// Nothing here is a correctness bug: every chunk is re-fetchable, which is why
// this has never caused an incident. It is a performance cliff waiting on the
// first time the fleet crosses diskPressureHighWaterPct — and as of 2026-08-18
// it never has: zero [cold-evict] lines and zero disk-pressure lines in the
// entire journal of any prod host.
//
// A REAL use-age signal is available but is not free, and the numbers are
// measured rather than guessed (node-1, 20480 chunks = one 20 GiB materialize):
//
//	in-process utimensat on every chunk read ... 98 ms  (+16% on a 609 ms warm
//	                                                     materialize)
//	sampled 1-in-64 ........................... 23 ms
//
// The touch would have to go in cas.cloneChunkInto — the hottest path in the
// product, run for every chunk of every create — so it is deliberately NOT done
// here as a drive-by. The cheap shape is relatime semantics in userspace: touch
// only when the existing mtime is already older than the shortest ladder rung,
// which costs nothing in steady state because hot chunks are already fresh.
//
// Until then this pass announces what it is actually doing, so nobody reads the
// ladder as an LRU it is not.
// chunkAgeSignal samples the chunk store and reports whether atime is a live
// use-signal or merely a copy of the write time.
//
// It exists because the difference is invisible from inside the eviction loop —
// atime is non-zero either way — and the whole meaning of the age ladder depends
// on it. Sampling is capped so this never becomes a walk of a 2M-file store.
// chunkDirForTest lets the test point the probe at a temp store; empty means
// the real cas.LocalChunkDir. Production never sets it.
var chunkDirForTest string

func chunkAgeSignal() (usable bool, sampled int) {
	const maxSample = 256
	root := cas.LocalChunkDir
	if chunkDirForTest != "" {
		root = chunkDirForTest
	}
	differ := 0
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || strings.HasSuffix(d.Name(), ".tmp") {
			return nil
		}
		if sampled >= maxSample {
			return filepath.SkipAll
		}
		fi, serr := d.Info()
		if serr != nil {
			return nil
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		if !ok {
			return nil
		}
		sampled++
		if st.Atim.Nano() != fi.ModTime().UnixNano() {
			differ++
		}
		return nil
	})
	// Any real read-tracking at all shows up as atime moving ahead of mtime on
	// at least some chunks. Zero difference across a whole sample means the
	// mount is not recording reads, so the ladder is ordering by write time.
	return differ > 0, sampled
}

func evictColdChunks() int64 {
	// Say it out loud, once per pass, at the only moment it matters. Prod has
	// never reached this code, so the first operator to see it will otherwise
	// reasonably assume the ladder is evicting least-recently-USED chunks.
	if usable, sampled := chunkAgeSignal(); sampled > 0 && !usable {
		log.Printf("[cold-evict] WARNING: atime is not tracking reads on this mount "+
			"(%d/%d sampled chunks have atime == mtime) — this ladder is evicting by WRITE age, "+
			"not by use. Base-template chunks are the OLDEST and will go FIRST, so expect "+
			"re-materialize cost on the next creates. See the docblock above.", sampled, sampled)
	}
	var freed int64
	for _, age := range coldChunkAgeLadder {
		if usedPct, ok := dataDiskUsedPct(); !ok || usedPct <= diskPressureLowWaterPct {
			return freed
		}
		cutoff := time.Now().Add(-age)
		var n int
		var bytes int64
		_ = filepath.WalkDir(cas.LocalChunkDir, func(p string, d fs.DirEntry, err error) error {
			if err != nil || d.IsDir() {
				return nil
			}
			// Never touch a partial write; the writer renames into place.
			if strings.HasSuffix(d.Name(), ".tmp") {
				return nil
			}
			fi, serr := d.Info()
			if serr != nil {
				return nil
			}
			lastTouchedNs := fi.ModTime().UnixNano()
			if st, sok := fi.Sys().(*syscall.Stat_t); sok && st.Atim.Nano() != 0 {
				lastTouchedNs = st.Atim.Nano()
			}
			if time.Unix(0, lastTouchedNs).After(cutoff) {
				return nil
			}
			sz := fi.Size()
			if rerr := os.Remove(p); rerr != nil {
				return nil
			}
			n++
			bytes += sz
			// Re-check the disk every 20k deletes so we stop as soon as we are
			// under the low-water mark instead of draining the whole rung.
			if n%20000 == 0 {
				if usedPct, ok := dataDiskUsedPct(); ok && usedPct <= diskPressureLowWaterPct {
					return fs.SkipAll
				}
			}
			return nil
		})
		freed += bytes
		if n > 0 {
			log.Printf("[cold-evict] age>%s: evicted %d chunks (%d MiB)", age, n, bytes>>20)
		}
	}
	return freed
}

// volEvictL1UnderPressure halves the volume daemon's block cache. Returns bytes
// freed (0 when volumes are off on this host).
func volEvictL1UnderPressure() int64 {
	c := volClient()
	if c == nil {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	freed, err := c.EvictL1(ctx, volL1Bytes.Load()/2)
	if err != nil {
		log.Printf("[disk-reclaim] volume block cache eviction: %v", err)
		return 0
	}
	return freed
}
