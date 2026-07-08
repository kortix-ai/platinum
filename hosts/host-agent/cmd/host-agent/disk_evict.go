package main

// Disk-pressure eviction + pre-consume capacity gate.
//
// GOAL: make local-disk exhaustion structurally impossible on a Platinum host,
// without a new daemon or any env knobs. Two cooperating mechanisms, both keyed
// on the fact that S3 (the CAS chunk store) is the durable copy — a local
// materialized rootfs / template / chunk can always be re-fetched on demand:
//
//   1. PRE-CONSUME GATE (event-driven, the real guarantee): before an op that
//      writes a big local file (a ~20 GB rootfs materialize is the only one that
//      isn't already guarded — template builds have their own guard in
//      template-from-docker.sh), ensureDiskHeadroom(need) frees stale LRU local
//      data to fit `need`, and if it STILL won't fit (everything is in use) the
//      caller REFUSES cleanly (failed-start → scheduler re-places elsewhere)
//      instead of writing until ENOSPC + a half-materialized rootfs.
//
//   2. HEADROOM MAINTENANCE (periodic, cheap/proactive): the hourly GC loop calls
//      ensureDiskHeadroom(0) which, when usage crosses the HIGH watermark, evicts
//      LRU down to the LOW watermark. So there's normally always room and the
//      gate rarely has to do work on the hot path.
//
// WHAT'S EVICTABLE (durable in S3, not in use, LRU-ordered by mtime):
//   a. Stopped per-sandbox jail dirs under vms/ that have a stop-snap sidecar
//      (stop-snap/stop-meta.json). That sidecar is only written after the stop
//      pushed rootfs+memory to S3 (uploadVMDirToS3), so the whole dir is
//      re-fetchable — and sandbox.start already re-pulls from S3 when the sidecar
//      is missing locally. We evict the WHOLE dir (not just rootfs.ext4): leaving
//      the sidecar would make loadAndResume find no rootfs AND skip the re-fetch.
//      These 21 GB-apparent dirs are the dominant consumer (227 of 234 dirs on a
//      prod host were stopped — reflink-shared, but their unique/CoW blocks and
//      memory images add up to terabytes).
//   b. Template rootfs.ext4 files under templates/ that have a .manifest-etag
//      sidecar (re-materializable from CAS in ~100 ms local / a few s from S3).
//      Same objects sweepUnusedTemplateRootfs reaps on a 72 h timer; here they're
//      also fair game under real disk pressure regardless of age.
//
// NEVER TOUCHED: anything a live VM needs. A jail dir is skipped if the sandbox
// is tracked in vms[] OR has a live CH api.sock OR was touched within a short
// grace window. Templates whose rootfs was touched in the last few minutes are
// skipped (a spawn may be reflink-cloning it right now). cas-chunks are left to
// casGC (content-addressed, tiny, high dedup value; casGC is fail-closed).

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sort"
	"sync"
	"syscall"
	"time"
)

// Watermarks as a fraction of total data-disk capacity. HIGH is where the
// periodic sweep kicks in; LOW is the target it (and the gate) free down to.
// Hardcoded (no knobs): 80/70 leaves a ~10% band so a busy host isn't
// continuously evicting, and on a 6.8 TB disk the 20% floor is ~1.4 TB — far
// more than any single materialize (~20 GB) or build needs.
const (
	diskHighWaterFrac = 0.80
	diskLowWaterFrac  = 0.70
)

// snapUploadedMarker sits in a stopped sandbox's stop-snap/ dir and is written
// (pause.go) ONLY after the full rootfs+memory S3 upload succeeded AND the CP
// persisted the snap refs. Its presence is the ONLY proof a jail dir is
// re-fetchable from S3 — stop-meta.json alone is written pre-upload, so keying
// eviction on it would delete the sole copy of a sandbox whose upload failed or
// whose host has S3 stop-snap disabled (data loss). We require this marker.
const snapUploadedMarker = ".snap-s3-uploaded"

// evictGrace: a jail dir / template touched more recently than this is never
// evicted — it may be mid-spawn (reflink clone in flight) or a just-stopped
// sandbox the user is about to resume. 15 min is comfortably past any spawn or
// stop critical section while still letting genuinely idle data go.
const evictGrace = 15 * time.Minute

// dataDiskFree returns (total, avail) bytes for the data disk. avail uses
// Bavail (space usable by non-root) — the number that actually matters for our
// writes, and the same one the build guard and heartbeat report.
func dataDiskFree() (total, avail int64, err error) {
	var st syscall.Statfs_t
	if err = syscall.Statfs(dataRoot, &st); err != nil {
		return 0, 0, err
	}
	return int64(st.Blocks) * int64(st.Bsize), int64(st.Bavail) * int64(st.Bsize), nil
}

// evictCand is one evictable local artifact.
type evictCand struct {
	path    string    // dir (jail) or file (template rootfs) to remove
	isDir   bool      // RemoveAll vs Remove
	mtime   time.Time // LRU key
	// approxBytes is what we EXPECT to reclaim. For reflinked files this
	// over-counts (shared blocks aren't freed until the last reference goes),
	// so we never trust it for the stop condition — we re-check df after each
	// delete. It's only used to order the walk and log an estimate.
	approxBytes int64
	extraFiles  []string // sidecars to remove alongside (e.g. .manifest-etag)
	label       string   // for logging
}

// collectEvictCandidates gathers stopped-sandbox jail dirs + re-materializable
// template rootfs files that are safe to evict, sorted LRU (oldest mtime first).
// It reads vms[] once under lock to know the live set.
func collectEvictCandidates() []evictCand {
	graceCut := time.Now().Add(-evictGrace)

	// Snapshot the live set: any sandbox tracked in vms[] is running/known-live
	// and must never be evicted.
	vmsMu.Lock()
	live := make(map[string]struct{}, len(vms))
	for id := range vms {
		live[id] = struct{}{}
	}
	vmsMu.Unlock()

	var cands []evictCand

	// (a) Stopped per-sandbox jail dirs with an S3-backed stop-snap.
	vmsDir := filepath.Join(dataRoot, "vms")
	if entries, err := os.ReadDir(vmsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			id := e.Name()
			if _, isLive := live[id]; isLive {
				continue // tracked live VM — never touch
			}
			jail := filepath.Join(vmsDir, id)
			// A live CH we didn't track (recovery race) still holds api.sock —
			// skip to be safe; sweepOrphanCH handles genuine orphans.
			if _, err := os.Stat(filepath.Join(jail, "api.sock")); err == nil {
				continue
			}
			// Must be PROVABLY re-fetchable from S3: the .snap-s3-uploaded marker
			// is written only after the full upload + CP ref persist (pause.go).
			// stop-meta.json alone is NOT sufficient — it's written before the
			// async, best-effort, feature-gated upload, so evicting on it would
			// destroy the sole copy of a sandbox whose upload failed. Data loss.
			if _, err := os.Stat(filepath.Join(jail, "stop-snap", snapUploadedMarker)); err != nil {
				continue
			}
			// stop-meta.json also present (loadAndResume/re-fetch need it).
			metaPath := filepath.Join(jail, "stop-snap", "stop-meta.json")
			mfi, err := os.Stat(metaPath)
			if err != nil {
				continue
			}
			// LRU key: newest of the jail dir mtime and the stop-meta mtime, so a
			// recently-stopped box (about to be resumed) is protected by the grace
			// window even if its rootfs bytes are old.
			mt := mfi.ModTime()
			if jfi, jerr := os.Stat(jail); jerr == nil && jfi.ModTime().After(mt) {
				mt = jfi.ModTime()
			}
			if mt.After(graceCut) {
				continue // too recently active — may resume imminently
			}
			cands = append(cands, evictCand{
				path:        jail,
				isDir:       true,
				mtime:       mt,
				approxBytes: dirApproxBytes(jail),
				label:       "stopped-sandbox " + id + " (re-fetch from S3 on resume)",
			})
		}
	}

	// (b) Re-materializable template rootfs.ext4 files.
	tplDir := filepath.Join(dataRoot, "templates")
	if entries, err := os.ReadDir(tplDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || e.Name() == "_kernel" {
				continue
			}
			rootfs := filepath.Join(tplDir, e.Name(), "rootfs.ext4")
			fi, err := os.Stat(rootfs)
			if err != nil {
				continue
			}
			// Only evict templates we can re-materialize (S3 manifest sidecar).
			etag := rootfs + ".manifest-etag"
			if _, serr := os.Stat(etag); serr != nil {
				continue
			}
			// LRU key: atime if the mount records it (reflink read bumps source
			// atime), else mtime — same heuristic sweepUnusedTemplateRootfs uses.
			mt := fi.ModTime()
			if st, ok := fi.Sys().(*syscall.Stat_t); ok && st.Atim.Nano() != 0 {
				if at := time.Unix(0, st.Atim.Nano()); at.After(mt) {
					mt = at
				}
			}
			if mt.After(graceCut) {
				continue // possibly reflink-cloning for a live spawn right now
			}
			cands = append(cands, evictCand{
				path:        rootfs,
				isDir:       false,
				mtime:       mt,
				approxBytes: fi.Size(),
				extraFiles:  []string{etag},
				label:       "template " + e.Name() + " rootfs (re-materialize from CAS)",
			})
		}
	}

	sort.Slice(cands, func(i, j int) bool { return cands[i].mtime.Before(cands[j].mtime) })
	return cands
}

// dirApproxBytes sums regular-file sizes under dir (apparent size). Best-effort;
// used only for logging/ordering, never for the stop condition.
func dirApproxBytes(dir string) int64 {
	var n int64
	_ = filepath.Walk(dir, func(_ string, info os.FileInfo, err error) error {
		if err == nil && info != nil && info.Mode().IsRegular() {
			n += info.Size()
		}
		return nil
	})
	return n
}

// evictMu serializes the whole gate decision so two concurrent materializes
// can't both observe the same freed space and then collectively ENOSPC.
// evictReserved is the sum of bytes promised to in-flight materializes but not
// yet reflected in df (chunks still streaming); the gate subtracts it from the
// observed avail so its decision accounts for concurrent pulls. Released via the
// returned release func when each materialize completes.
var (
	evictMu       sync.Mutex
	evictReserved int64
)

// ensureDiskHeadroom guarantees at least `need` bytes are (and stay) free on the
// data disk for the caller's about-to-write payload, evicting stale-but-S3-durable
// local data LRU-first to get there. Pass 0 for pure headroom maintenance (the
// periodic sweep), which targets the LOW watermark whenever usage is above the
// HIGH watermark and reserves nothing.
//
// Returns (release, nil) once the target is met (or was already met). `release`
// frees this call's reservation and must be called (defer) when the write
// finishes; it's a no-op for headroom mode. Returns (nil-release, err) only in
// gate mode (need>0) when, after evicting everything evictable, `need` STILL
// won't fit — the caller must then refuse the op cleanly. In headroom mode
// (need==0) it never errors: it frees what it can and logs; a still-full disk is
// a capacity problem for alerting, not a reason to fail the GC loop.
//
// Serialized by evictMu: the decision + reservation are atomic, so concurrent
// gates each see the running reservation of the others. After each delete it
// RE-STATS the disk rather than trusting per-candidate size estimates, because
// reflinked files only free their unique blocks — the honest signal is df.
func ensureDiskHeadroom(need int64) (func(), error) {
	noop := func() {}
	evictMu.Lock()
	defer evictMu.Unlock()

	total, availRaw, err := dataDiskFree()
	if err != nil || total <= 0 {
		return noop, nil // can't stat — don't block the caller; build guard is the backstop
	}
	// Effective free space = df avail minus what concurrent materializes have
	// already promised to write. This is what makes the gate reservation-safe.
	avail := availRaw - evictReserved

	// Reserve immediately on success (before unlocking) so the next concurrent
	// gate sees these bytes as taken. release() gives them back.
	reserve := func() func() {
		evictReserved += need
		return func() {
			evictMu.Lock()
			evictReserved -= need
			if evictReserved < 0 {
				evictReserved = 0
			}
			evictMu.Unlock()
		}
	}

	lowTarget := int64(float64(total) * (1 - diskLowWaterFrac)) // avail we want to reach
	// Target avail = max(need + a slice of slack, the LOW-watermark free floor).
	// The slack over `need` avoids evicting exactly-to-the-byte and immediately
	// tripping the guard again on the next op.
	target := lowTarget
	if need > 0 {
		wantForOp := need + need/10 + (256 << 20) // need + 10% + 256 MiB
		if wantForOp > target {
			target = wantForOp
		}
	}

	if avail >= target {
		if need > 0 {
			return reserve(), nil // enough room — reserve these bytes and proceed
		}
		return noop, nil // headroom already fine — nothing to do
	}

	mode := "headroom"
	if need > 0 {
		mode = fmt.Sprintf("gate(need=%dMiB)", need>>20)
	}
	log.Printf("[disk-evict] %s: avail=%dGiB/%dGiB below target=%dGiB — evicting LRU S3-durable local data",
		mode, avail>>30, total>>30, target>>30)

	cands := collectEvictCandidates()
	evicted := 0
	var estFreed int64
	for _, c := range cands {
		if c.isDir {
			if err := os.RemoveAll(c.path); err != nil {
				log.Printf("[disk-evict] remove %s: %v", c.path, err)
				continue
			}
		} else {
			if err := os.Remove(c.path); err != nil {
				log.Printf("[disk-evict] remove %s: %v", c.path, err)
				continue
			}
			for _, x := range c.extraFiles {
				_ = os.Remove(x)
			}
		}
		evicted++
		estFreed += c.approxBytes
		log.Printf("[disk-evict] evicted %s (last-active %s, ~%dMiB)",
			c.label, c.mtime.Format(time.RFC3339), c.approxBytes>>20)

		// Re-stat: reflink sharing means estimates lie. Stop the moment df
		// (minus concurrent reservations) says we're clear.
		if _, availRaw, err = dataDiskFree(); err == nil {
			avail = availRaw - evictReserved
			if avail >= target {
				break
			}
		}
	}

	if _, availRaw, err = dataDiskFree(); err == nil {
		avail = availRaw - evictReserved
	}
	log.Printf("[disk-evict] %s done: evicted=%d est~%dMiB, avail now %dGiB (target %dGiB)",
		mode, evicted, estFreed>>20, avail>>30, target>>30)

	// Refuse using a 256 MiB margin over `need` (matching the materializer's own
	// checkDiskSpace) so the decision is conservative. `avail` here is already
	// net of concurrent reservations.
	if need > 0 && avail < need+(256<<20) {
		// Gate mode and STILL short after evicting everything evictable — every
		// remaining byte backs a live/needed VM (or an in-flight sibling pull).
		// Refuse cleanly.
		return nil, fmt.Errorf("insufficient disk to materialize: need %dMiB (+256MiB margin), only %dMiB free (net of in-flight) after evicting %d stale item(s); remaining local data backs live sandboxes",
			need>>20, avail>>20, evicted)
	}
	if need > 0 {
		return reserve(), nil
	}
	return noop, nil
}
