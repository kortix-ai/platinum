package main

// A FAILED SNAPSHOT PUSH IS RETRIED, NOT ABANDONED.
//
// startSnapUploadInBackground pushes a stop's rootfs+RAM image to S3 once. If
// that push failed — a PUT past its 60 s deadline, the whole push past its
// 30-minute deadline, a queue wait that outlived it, a partial upload, or the
// snap-refs POST to the control plane — it cleared the refs and gave up
// "until its next stop uploads". Nothing retried. The sandbox sat on the host
// with the ONLY copy of its memory image.
//
// What that costs, prod 2026-09-16: one tenant stop/start-cycles hundreds of
// sandboxes in bursts. Two bursts (17:xx and 19:xx UTC) saturated node-6's 16
// push slots, pushes queued 24 minutes at the median (max 3 h 39 min) and 460
// of them failed on `PUT: context deadline exceeded`. Each failure left a
// 4 GiB memory-ranges file that nothing may evict (the control plane offers
// the evictor only PUSHED images), nothing may migrate (no off-host copy) and
// nothing will retry. By 21:30 node-6 held 585 such images — 998 GiB — its
// data disk was at 91 %, the disk-pressure evictor found "0 of 1025 offered"
// evictable, and the host was one heartbeat from a disk_pressure cordon. The
// pushes themselves had been succeeding again for an hour: the pile was purely
// the abandoned ones. node-5 carried 292 more.
//
// So a failed push schedules itself again with backoff (2, 6, 18, 54 minutes,
// then it stops trying) for as long as the same capture is still what is on
// disk: the stop-meta it was staged from is unchanged, and the box is not
// running. A newer stop supersedes the retry exactly as it supersedes a live
// push. The retry re-enters the ordinary path — same staging clone, same push
// slot, same capture token — so a retry that lands is indistinguishable from
// a first push that did, and the control plane's freshness rules still apply.
//
// PT_SNAP_PUSH_RETRIES=0 disables the retries.

import (
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// snapPushRetryDelays: attempt N (1-based) waits snapPushRetryDelays[N-1].
// Geometric ×3 from two minutes: a transient S3 tail (the observed case)
// clears within the first two; a queue that is still saturated an hour later
// is a host-level problem the last two give a chance to drain.
var snapPushRetryDelays = []time.Duration{2 * time.Minute, 6 * time.Minute, 18 * time.Minute, 54 * time.Minute}

// snapPushRetryDelay: how long attempt N waits, or false when there is no
// attempt N (past the last delay, or retries disabled).
func snapPushRetryDelay(attempt int) (time.Duration, bool) {
	if os.Getenv("PT_SNAP_PUSH_RETRIES") == "0" {
		return 0, false
	}
	if attempt < 1 || attempt > len(snapPushRetryDelays) {
		return 0, false
	}
	return snapPushRetryDelays[attempt-1], true
}

type snapPushRetryRec struct {
	token    string
	attempts int
	timer    *time.Timer
}

var (
	snapPushRetryMu sync.Mutex
	snapPushRetries = map[string]*snapPushRetryRec{} // sandboxID → the pending/known retry state
)

func stopMetaPath(sandboxID string) string {
	return filepath.Join(dataRoot, "vms", sandboxID, "stop-snap", "stop-meta.json")
}

// snapPushRetryStillWanted: is the capture this retry was scheduled for still
// the one on disk, with nothing running on top of it? The stop-meta's mtime is
// the capture identity — every stop rewrites it.
func snapPushRetryStillWanted(sandboxID string, metaMtime time.Time) (bool, string) {
	fi, err := os.Stat(stopMetaPath(sandboxID))
	if err != nil {
		return false, "its stop-snap is gone"
	}
	if !fi.ModTime().Equal(metaMtime) {
		return false, "a newer stop replaced the capture"
	}
	vmsMu.Lock()
	_, running := vms[sandboxID]
	vmsMu.Unlock()
	if running {
		return false, "the sandbox is running again"
	}
	return true, ""
}

// scheduleSnapPushRetry: called by the push goroutine on a failure that was
// not a cancellation. Bookkeeping is per capture token: a new stop's first
// failure starts a fresh count.
func scheduleSnapPushRetry(sandboxID, jailDirSnap, token string, cause error) {
	snapPushRetryMu.Lock()
	defer snapPushRetryMu.Unlock()
	rec := snapPushRetries[sandboxID]
	if rec == nil || rec.token != token {
		if rec != nil && rec.timer != nil {
			rec.timer.Stop()
		}
		rec = &snapPushRetryRec{token: token}
	}
	attempt := rec.attempts + 1
	delay, ok := snapPushRetryDelay(attempt)
	if !ok {
		delete(snapPushRetries, sandboxID)
		log.Printf("[host-agent] sandbox %s: snap→S3 not retried again after %d attempt(s) — its memory image stays on this host "+
			"until its next stop uploads (unevictable, unmigratable): %v", sandboxID, rec.attempts, cause)
		return
	}
	fi, err := os.Stat(stopMetaPath(sandboxID))
	if err != nil {
		delete(snapPushRetries, sandboxID)
		return // no capture on disk any more: nothing to push
	}
	mtime := fi.ModTime()
	rec.attempts = attempt
	rec.timer = time.AfterFunc(delay, func() { runSnapPushRetry(sandboxID, jailDirSnap, token, mtime, attempt) })
	snapPushRetries[sandboxID] = rec
	log.Printf("[host-agent] sandbox %s: snap→S3 retry %d/%d in %s: %v", sandboxID, attempt, len(snapPushRetryDelays), delay, cause)
}

func runSnapPushRetry(sandboxID, jailDirSnap, token string, mtime time.Time, attempt int) {
	if ok, why := snapPushRetryStillWanted(sandboxID, mtime); !ok {
		snapPushRetryForget(sandboxID)
		log.Printf("[host-agent] sandbox %s: snap→S3 retry %d dropped — %s", sandboxID, attempt, why)
		return
	}
	mu := getSnapUploadLock(sandboxID)
	mu.Lock()
	// A stop may have been mid-flight while we waited for the lock: re-check
	// under it, the same way the first push is ordered behind the pause.
	if ok, why := snapPushRetryStillWanted(sandboxID, mtime); !ok {
		mu.Unlock()
		snapPushRetryForget(sandboxID)
		log.Printf("[host-agent] sandbox %s: snap→S3 retry %d dropped — %s", sandboxID, attempt, why)
		return
	}
	log.Printf("[host-agent] sandbox %s: snap→S3 retry %d starting", sandboxID, attempt)
	if !startSnapUploadInBackground(sandboxID, jailDirSnap, mu, token) {
		mu.Unlock()
	}
}

// snapPushRetryForget: the capture is settled (pushed, superseded, or gone).
func snapPushRetryForget(sandboxID string) {
	snapPushRetryMu.Lock()
	defer snapPushRetryMu.Unlock()
	if rec := snapPushRetries[sandboxID]; rec != nil && rec.timer != nil {
		rec.timer.Stop()
	}
	delete(snapPushRetries, sandboxID)
}

// snapPushRetrySupersede: a push for a DIFFERENT capture of this sandbox is
// starting; a retry still pending for the old one must not fire into it.
func snapPushRetrySupersede(sandboxID, token string) {
	snapPushRetryMu.Lock()
	defer snapPushRetryMu.Unlock()
	rec := snapPushRetries[sandboxID]
	if rec == nil || rec.token == token {
		return
	}
	if rec.timer != nil {
		rec.timer.Stop()
	}
	delete(snapPushRetries, sandboxID)
}

// snapPushRetryPending: test seam — attempts recorded for the sandbox (0 = none).
func snapPushRetryPending(sandboxID string) int {
	snapPushRetryMu.Lock()
	defer snapPushRetryMu.Unlock()
	if rec := snapPushRetries[sandboxID]; rec != nil {
		return rec.attempts
	}
	return 0
}
