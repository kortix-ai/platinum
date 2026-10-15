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
//   - steady state: evicted once the box has been stopped stopSnapLocalTTL
//     (15 min). Measured the same night: a resume from the local image takes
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
// WHO DECIDES WHAT IS DROPPABLE: the control plane. Only it knows whether the
// push for THIS stop landed (snap_refs_uploaded_at >= stopped_at) and whether
// the refs are complete. The host asks, then re-checks locally that nothing
// is running on the id and that no stop/push holds the sandbox's upload lock,
// and deletes stop-snap/ plus any staging clone. rootfs.ext4 is never touched,
// and a small record says which capture it is (stopsnap_rootfs_reuse.go).

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"time"
)

// stopSnapLocalTTL: how long a pushed memory image stays on the host after its
// stop before the steady-state sweep drops it.
const stopSnapLocalTTL = 15 * time.Minute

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
// than olderThan. A var so tests can answer without a control plane.
var evictableStopSnaps = func(olderThan time.Duration, limit int) ([]string, error) {
	var out struct {
		IDs []string `json:"ids"`
	}
	err := postJSON(fmt.Sprintf("/internal/hosts/%s/evictable-stop-snaps", hostID),
		map[string]any{"olderThanMin": int(olderThan.Minutes()), "limit": limit}, &out)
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

// evictPushedStopSnaps drops the local memory images the control plane says
// are in S3. Returns how many were evicted and the logical bytes released.
func evictPushedStopSnaps(olderThan time.Duration, reason string) (int, int64) {
	// Ask for the whole eligible population, not the 500 OLDEST. The CP orders
	// by stopped_at and knows nothing about local state, so once the oldest 500
	// had been evicted (by an earlier sweep, or by hand on 2026-09-15) every
	// later sweep was offered exactly those 500 again, skipped all of them, and
	// never reached the ~1,400 newer images that were actually on disk: node-1
	// 93 %, node-4 89 %, "skipped 500 of 500 offered" on every sweep while the
	// disk-pressure cordon held. 5000 is the endpoint's ceiling and comfortably
	// above any host's stopped population (≤ 2,000 today).
	ids, err := evictableStopSnaps(olderThan, stopSnapOfferLimit)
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
		log.Printf("[stopsnap-evict] %s: evicted %d pushed memory image(s) stopped >%s (%d MiB logical), skipped %d of %d offered",
			reason, evicted, olderThan, freed>>20, skipped, len(ids))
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
// drop pushed images older than stopSnapLocalTTL and any orphan staging.
//
// Orphaned stop snapshot restore candidates are swept on the same loop, but
// only every snapshotRestoreSweepInterval: a candidate becomes removable after
// hours (staleSnapshotRestoreCandidateAge), and the sweep reads every jail.
func stopSnapSweepLoop() {
	t := time.NewTicker(stopSnapSweepInterval)
	defer t.Stop()
	var lastRestoreSweep time.Time
	for now := range t.C {
		evictPushedStopSnaps(stopSnapLocalTTL, "steady-state")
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
