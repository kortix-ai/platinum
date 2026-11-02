package main

// ── STOPPED SANDBOXES DO NOT KEEP THEIR RAM ON THE HOST FOREVER ──────────────
//
// Every stop writes the guest's RAM to <jail>/stop-snap/memory-ranges (4 GiB
// for a 4 GiB box) and pushes it to S3. Nothing ever dropped the local copy:
// it stayed until auto-archive, seven days later by default. Prod 2026-09-15
// 20:00 UTC: 1,117 stopped sandboxes on node-1 held 4.5 TB of memory files,
// node-4 2.9 TB, one tenant 2,318 stopped boxes fleet-wide - ~9 TB of RAM
// images on three 6.8 TB disks, every one of them already in S3. The disks
// sat at the 85 % reclaim line; the reclaimer, which did not know these files
// were droppable, evicted 520 GB of the CAS chunk cache instead, the next
// spawns pulled those chunks back from S3, the disk was at 85 % again four
// minutes later, and S3 answered every fleet read late. Creates were refused,
// template builds ran past Kortix's 12-minute limit. 857 snapshots were
// evicted by hand that night; two of those boxes resumed from S3 in 2.2 s
// and 1.0 s (the same "local stop-snap missing; fetching from S3" path every
// cross-host migration uses).
//
// So the local memory image is a CACHE with a lifetime, not the copy of
// record:
//   - steady state: evicted once the box has been stopped for the lifetime
//     the control plane sets (stopsnap.local_ttl_min, 60 min by default since
//     2026-10-16; see "THE LIFETIME" below), never less than stopSnapLocalTTL
//     (15 min) unless the CP config says so. Measured the same night: a resume from the local image takes
//     1.9 s, a resume from S3 through the CAS cache 1.0-2.2 s - the push
//     already leaves the memory chunks in the local chunk cache, so the raw
//     4 GiB file buys nothing past the first few minutes. And the churn is
//     what sets the number: one tenant stops ~300 boxes an hour at 4 GiB each,
//     1.2 TB/h of new images; after the 857-box hand eviction at 20:10 the
//     disks were back at 85% by 21:00. A 3 h TTL would settle at ~3.6 TB of
//     images per host - the line, not an equilibrium.
//   - under disk pressure: evicted from 5 minutes, BEFORE the reclaimer
//     touches templates or chunks, which the fleet needs and re-pulls.
//
// THE LIFETIME (2026-10-16): 15 min sent ~96% of starts through the S3 fetch,
// the path behind ~70% of all prod user wait. Boxes that fetched had been
// stopped p50 34 min, p90 53 min; 91% came back within an hour. A 24 h replay
// of every stop and next start per host (prod 2026-10-15/16): 60 min serves
// ~1,000-1,250 more starts a day locally per host (~5,200 fleet) and holds
// +195-245 GiB more on average, +200-316 GiB at the worst 5-minute peak (.121:
// 301 -> 617 GiB), ~3.1 GiB allocated per image, on 7.45 TB disks at 57-69%.
// The 2026-09-15 churn (~300 stops/h/host at 4 GiB, 1.2 TB/h) is not today's
// (142-179 stops/h). The lifetime is the CP's (app_config, live, no host roll)
// so it can be lowered in seconds; and the host only lets the CP lengthen it
// while its data disk is below stopSnapLongTTLMaxDiskPct. At or above that it
// falls back to stopSnapLocalTTL by itself, oldest stop first, and at the 85%
// line the pressure path drops anything pushed and older than 5 min.
//
// THE VOLUME CACHE YIELDS FIRST (2026-10-30): nothing else gave way between 75%
// and 85%. The volume block cache (vold's L1, capped at ~20% of the disk)
// yields only at the volume-cache line (~91%) and the chunk valve at 85%, so a
// filling cache pushed the disk past 75% and the stop images paid for it. Prod
// .122 crossed 75% at 04:00 UTC with 1,309 GiB of volume cache: from 06:00 13-14
// of every ~15 resumes an hour fetched (2.7-4.2 s instead of ~0.8 s) while the
// other hosts fetched 0-1. Trimming 475 GiB off the cache's LRU tail by hand
// took the disk 80% -> 73% and the next sweep was back on the CP's lifetime. Now
// the sweep does that itself before it falls back to the floor: it trims the
// coldest volume blocks to stopSnapLineHysteresisPct under the line, never below
// a quarter of the cache's own limit, and only when that is enough to get under
// the line (a disk full of non-cache bytes keeps its volume cache).
//
// WHO DECIDES WHAT IS DROPPABLE: the control plane. Only it knows whether the
// push for THIS stop landed (snap_refs_uploaded_at >= stopped_at) and whether
// the refs are complete. The host asks, then re-checks locally that nothing
// is running on the id and that no stop/push holds the sandbox's upload lock,
// and deletes stop-snap/ plus any staging clone. rootfs.ext4 is never touched,
// and a small record says which capture it is (stopsnap_rootfs_reuse.go).

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

// stopSnapLocalTTL: the floor lifetime of a pushed memory image after its stop:
// what the steady-state sweep asks for when the control plane may not lengthen
// it (an older CP ignores the steady flag; a disk at or above
// stopSnapLongTTLMaxDiskPct never sends it).
const stopSnapLocalTTL = 15 * time.Minute

// stopSnapLongTTLMaxDiskPct: below this data-disk use the steady sweep lets the
// control plane choose the lifetime (stopsnap.local_ttl_min). At or above it,
// or with an unreadable disk, the floor applies. 75% leaves the worst measured
// 60-min peak (+316 GiB on a 7.45 TB disk, ~4 points) under the 85% reclaim
// line with room to spare.
const stopSnapLongTTLMaxDiskPct = 75

// stopSnapDiskUsedPct is dataDiskUsedPct; a var so tests can set the disk.
var stopSnapDiskUsedPct = dataDiskUsedPct

// stopSnapPressureAge: under disk pressure, anything pushed and stopped longer
// than this goes first.
const stopSnapPressureAge = 5 * time.Minute

// stopSnapSweepInterval is the steady-state sweep cadence.
const stopSnapSweepInterval = 5 * time.Minute

// stopSnapOfferLimit is how many evictable ids one sweep asks the CP for — the
// endpoint's maximum. See evictPushedStopSnaps for why it is not smaller.
const stopSnapOfferLimit = 5000

// evictableStopSnaps asks the control plane which of THIS host's stopped
// sandboxes have a complete, fresh S3 snapshot and have been stopped longer
// than olderThan. steady lets the CP replace olderThan with its configured
// steady-state lifetime (stopsnap.local_ttl_min); a CP that predates the flag
// ignores it and answers for olderThan. A var so tests can answer without a
// control plane.
var evictableStopSnaps = func(olderThan time.Duration, limit int, steady bool) ([]string, error) {
	var out struct {
		IDs []string `json:"ids"`
	}
	body := map[string]any{"olderThanMin": int(olderThan.Minutes()), "limit": limit}
	if steady {
		body["steady"] = true
	}
	err := postJSON(fmt.Sprintf("/internal/hosts/%s/evictable-stop-snaps", hostID), body, &out)
	if err != nil {
		return nil, err
	}
	return out.IDs, nil
}

// stopSnapEvictable reports whether the id is safe to evict on THIS host right
// now: nothing tracked as running, no live hypervisor on its socket, a memory
// image actually present.
func stopSnapEvictable(id string) (snapDir string, memBytes int64, ok bool) {
	jail := filepath.Join(dataRoot, "vms", id)
	vmsMu.Lock()
	_, running := vms[id]
	vmsMu.Unlock()
	if running {
		return "", 0, false
	}
	if findCHPidForSock(filepath.Join(jail, "api.sock")) > 0 {
		return "", 0, false
	}
	snapDir = filepath.Join(jail, "stop-snap")
	if _, err := os.Stat(filepath.Join(snapDir, "stop-meta.json")); err != nil {
		return "", 0, false
	}
	fi, err := os.Stat(filepath.Join(snapDir, "memory-ranges"))
	if err != nil {
		return "", 0, false // disk-only stop: nothing worth evicting
	}
	return snapDir, fi.Size(), true
}

// steadyStopSnapLifetimeFromCP reports whether this steady-state sweep may let
// the control plane lengthen the lifetime: only with a readable data disk below
// stopSnapLongTTLMaxDiskPct. It also returns the disk use it read.
func steadyStopSnapLifetimeFromCP() (bool, int) {
	usedPct, ok := stopSnapDiskUsedPct()
	return ok && usedPct < stopSnapLongTTLMaxDiskPct, usedPct
}

// stopSnapLineHysteresisPct: how far under stopSnapLongTTLMaxDiskPct the
// volume cache yields to, so the blocks it admits next do not put the disk
// straight back on the line.
const stopSnapLineHysteresisPct = 2

// planVolumeYieldForStopSnaps returns how many bytes of volume block cache to
// evict so the data disk drops under the stop-snapshot lifetime line: 0 when it
// is already under, or when the cache, kept at a quarter of its limit, could
// not get it there. At most evictPassMaxBytes per sweep; the next sweep goes on.
func planVolumeYieldForStopSnaps(total, used, volBytes, volMax int64) int64 {
	need := used - total*(stopSnapLongTTLMaxDiskPct-stopSnapLineHysteresisPct)/100
	if need <= 0 {
		return 0
	}
	spare := volBytes - volMax/4
	if spare <= 0 || used-spare >= total*stopSnapLongTTLMaxDiskPct/100 {
		return 0
	}
	take := need
	if spare < take {
		take = spare
	}
	if c := evictPassMaxBytes(total); c < take {
		take = c
	}
	return take
}

// yieldVolumeCacheForStopSnaps evicts the volume block cache's LRU tail per
// planVolumeYieldForStopSnaps and returns the bytes freed. A var so tests can
// stand in for the daemon.
var yieldVolumeCacheForStopSnaps = func() int64 {
	c := volClient()
	if c == nil {
		return 0
	}
	total, used, ok := dataDiskBytes()
	if !ok {
		return 0
	}
	vol, volMax := volL1Bytes.Load(), volL1MaxBytes.Load()
	take := planVolumeYieldForStopSnaps(total, used, vol, volMax)
	if take <= 0 {
		return 0
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	freed, err := c.EvictL1(ctx, vol-take)
	if err != nil {
		log.Printf("[stopsnap-evict] volume block cache eviction: %v", err)
		return 0
	}
	volL1Bytes.Add(-freed)
	log.Printf("[stopsnap-evict] data disk at the %d%% stop-snapshot lifetime line: evicted %d MiB of volume block cache (planned %d MiB, cache now ~%d MiB of %d MiB)",
		stopSnapLongTTLMaxDiskPct, freed>>20, take>>20, (vol-freed)>>20, volMax>>20)
	return freed
}

// evictSteadyStateStopSnaps is one steady-state sweep: the CP's lifetime while
// the disk has room, the stopSnapLocalTTL floor once it does not and the volume
// cache cannot make that room.
func evictSteadyStateStopSnaps() (int, int64) {
	cpLifetime, usedPct := steadyStopSnapLifetimeFromCP()
	if !cpLifetime && yieldVolumeCacheForStopSnaps() > 0 {
		cpLifetime, usedPct = steadyStopSnapLifetimeFromCP()
	}
	reason := "steady-state"
	if !cpLifetime {
		reason = fmt.Sprintf("steady-state (data disk %d%% >= %d%%: %s floor)", usedPct, stopSnapLongTTLMaxDiskPct, stopSnapLocalTTL)
	}
	return evictStopSnaps(stopSnapLocalTTL, cpLifetime, reason)
}

// evictPushedStopSnaps drops the local memory images the control plane says
// are in S3 and stopped longer than olderThan, exactly (the disk-pressure path).
// Returns how many were evicted and the logical bytes released.
func evictPushedStopSnaps(olderThan time.Duration, reason string) (int, int64) {
	return evictStopSnaps(olderThan, false, reason)
}

func evictStopSnaps(olderThan time.Duration, steady bool, reason string) (int, int64) {
	// Ask for the whole eligible population, not the 500 OLDEST. The CP orders
	// by stopped_at and knows nothing about local state, so once the oldest 500
	// had been evicted (by an earlier sweep, or by hand on 2026-09-15) every
	// later sweep was offered exactly those 500 again, skipped all of them, and
	// never reached the ~1,400 newer images that were actually on disk: node-1
	// 93 %, node-4 89 %, "skipped 500 of 500 offered" on every sweep while the
	// disk-pressure cordon held. 5000 is the endpoint's ceiling and comfortably
	// above any host's stopped population (≤ 2,000 today).
	ids, err := evictableStopSnaps(olderThan, stopSnapOfferLimit, steady)
	if err != nil {
		log.Printf("[stopsnap-evict] %s: could not ask the control plane which snapshots are in S3 — evicting nothing: %v", reason, err)
		return 0, 0
	}
	evicted, skipped := 0, 0
	var freed int64
	for _, id := range ids {
		if sandboxBusy(id) {
			skipped++ // a command is in flight; see below
			continue
		}
		mu := getSnapUploadLock(id)
		if !mu.TryLock() {
			skipped++ // a stop or push owns this sandbox right now
			continue
		}
		func() {
			defer mu.Unlock()
			lifecycle := getSnapStagingLock(id)
			if !lifecycle.TryLock() {
				skipped++ // a restore/start/publication owns the snapshot right now
				return
			}
			defer lifecycle.Unlock()
			// Checked again under both locks. A sandbox.start releases the
			// lifecycle lock as soon as CH has restored, then runs its
			// post-resume steps (CA sync, volume replays, and on failure a
			// stopVMKeepDisk + disk-only downgrade that rewrites stop-meta.json)
			// with only its in-flight hold. A start that has not reached the lock
			// yet marks itself busy at dispatch and will wait on the lock we hold,
			// then fetch what this eviction removed, which is the eviction
			// contract anyway. Skipping cannot starve: a hold lasts one command,
			// and the next sweep (stopSnapSweepInterval) offers the id again.
			if sandboxBusy(id) {
				skipped++
				return
			}
			jailDir := filepath.Join(dataRoot, "vms", id)
			if err := recoverSnapshotRestoreTransaction(id, jailDir); err != nil {
				log.Printf("[stopsnap-evict] %s: restore transaction recovery failed; evicting nothing: %v", id, err)
				skipped++
				return
			}
			snapDir, size, ok := stopSnapEvictable(id)
			if !ok {
				skipped++
				return
			}
			// The disk stays; record which capture it is, so a same-host start
			// reflinks it instead of rebuilding it through CAS
			// (stopsnap_rootfs_reuse.go). A pair that cannot be proven intact
			// gets no record and the start fetches both halves, as before.
			if err := recordEvictedStopCapture(jailDir, snapDir); err != nil {
				log.Printf("[stopsnap-evict] %s: rootfs kept without a reuse record (the next start fetches it): %v", id, err)
			}
			if err := os.RemoveAll(snapDir); err != nil {
				log.Printf("[stopsnap-evict] %s: %s not removed: %v", id, snapDir, err)
				skipped++
				return
			}
			_ = os.RemoveAll(snapUploadStagingDir(id))
			evicted++
			freed += size
		}()
	}
	if evicted > 0 || len(ids) > 0 {
		lifetime := olderThan.String()
		if steady {
			lifetime = "the control plane's stopsnap.local_ttl_min"
		}
		log.Printf("[stopsnap-evict] %s: evicted %d pushed memory image(s) stopped > %s (%d MiB logical), skipped %d of %d offered",
			reason, evicted, lifetime, freed>>20, skipped, len(ids))
	}
	return evicted, freed
}

// sweepOrphanSnapStaging removes staging clones no push owns. A push that
// dies with its agent (a host roll SIGKILLs them) leaves snap-upload/<id>
// behind, and it was only ever cleared by that sandbox's NEXT push - a sandbox
// that never stops again keeps it forever. node-1 carried 234 of them on
// 2026-09-15. A dir whose sandbox has no push in flight (its upload lock is
// free) and is older than an hour is a corpse.
func sweepOrphanSnapStaging() int {
	root := filepath.Join(dataRoot, "snap-upload")
	entries, err := os.ReadDir(root)
	if err != nil {
		return 0
	}
	removed := 0
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		id := e.Name()
		info, err := e.Info()
		if err != nil || time.Since(info.ModTime()) < time.Hour {
			continue
		}
		mu := getSnapUploadLock(id)
		if !mu.TryLock() {
			continue // a push owns it
		}
		if err := os.RemoveAll(filepath.Join(root, id)); err == nil {
			removed++
		}
		mu.Unlock()
	}
	if removed > 0 {
		log.Printf("[stopsnap-evict] removed %d orphan staging clone(s) under %s", removed, root)
	}
	return removed
}

// stopSnapSweepLoop is the steady-state half: every stopSnapSweepInterval,
// drop pushed images past their lifetime (evictSteadyStateStopSnaps) and any
// orphan staging.
//
// Orphaned stop snapshot restore candidates are swept on the same loop, but
// only every snapshotRestoreSweepInterval: a candidate becomes removable after
// hours (staleSnapshotRestoreCandidateAge), and the sweep reads every jail.
func stopSnapSweepLoop() {
	t := time.NewTicker(stopSnapSweepInterval)
	defer t.Stop()
	var lastRestoreSweep time.Time
	for now := range t.C {
		evictSteadyStateStopSnaps()
		sweepOrphanSnapStaging()
		lastRestoreSweep = sweepSnapshotRestoreLeftoversIfDue(now, lastRestoreSweep)
	}
}

// snapshotRestoreSweepInterval is how often the steady-state loop sweeps
// orphaned restore candidates and expired quarantine directories.
const snapshotRestoreSweepInterval = time.Hour

// sweepSnapshotRestoreLeftoversIfDue runs sweepStaleSnapshotRestoreCandidates
// when snapshotRestoreSweepInterval has passed since last (the zero time is
// always due) and returns the new last-run time. The sweep logs its own
// summary.
func sweepSnapshotRestoreLeftoversIfDue(now, last time.Time) time.Time {
	if !last.IsZero() && now.Sub(last) < snapshotRestoreSweepInterval {
		return last
	}
	sweepStaleSnapshotRestoreCandidates()
	return now
}
