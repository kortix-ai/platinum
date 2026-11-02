package main

// Stop snapshots of big guests take a slot, a few at a time per host.
//
// A stop writes the guest's memory image through CH's `snapshot`, which has
// 180 s (pause.go) before the VMM is called wedged. One 12 GiB image writes
// in ~6.5 s on prod .122, but the host's disk does not get faster with more
// writers, so N at once each take ~N times as long (.122, 24 h, 547 stops with
// a snapshot over 3 s: p50 6.5 s alone, 7.4 s beside one other, 9.2 s beside
// two, 22 s beside 3-11, 63 s beside 12+, max 95 s).
//
// 2026-10-31 13:05 one tenant stopped 16 of its 12 GiB boxes on .122 within
// 40 s while a 7 GB live backup uploaded. Every snapshot passed 180 s, the
// resume that should have put each VM back ran into the still-writing VMM, and
// all 16 were force-torn down: 13 stopped DISK-ONLY (memorySaved=false, the
// guest's RAM thrown away) and 3 stops failed. Two at a time, the same 16
// images would have taken ~1 min in all, every one of them saved.
//
// So a guest of at least stopSnapBigMB takes a slot before its filesystem is
// frozen (a stop waiting here leaves its VM running and untouched) and gives
// it back the moment CH's snapshot returns. A smaller guest never waits: its
// image is a fraction of a second of disk. The wait is bounded below the
// command's CP deadline (stopVisibilityTimeoutS: 525 s for 12 GiB); a stop
// that cannot get a slot in time goes ahead without one, as every stop did
// before this.
//
// PT_STOP_SNAPSHOT_BIG_SLOTS sets the slots (default 2; 0 turns the gate off),
// PT_STOP_SNAPSHOT_BIG_MB the size that takes one (default 8192).

import (
	"log"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// stopSnapSlotWaitMax bounds the wait for a slot. 16 big stops two at a time
// at ~8 s each is ~1 min for the last one.
const stopSnapSlotWaitMax = 120 * time.Second

var (
	stopSnapSlots = make(chan struct{}, stopSnapSlotCount())
	stopSnapBigMB = envInt("PT_STOP_SNAPSHOT_BIG_MB", 8192)
)

func stopSnapSlotCount() int {
	v := strings.TrimSpace(os.Getenv("PT_STOP_SNAPSHOT_BIG_SLOTS"))
	if v == "" {
		return 2
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 0 {
		log.Printf("[host-agent] PT_STOP_SNAPSHOT_BIG_SLOTS=%q is not a non-negative integer — using 2", v)
		return 2
	}
	return n
}

// acquireStopSnapSlot takes a slot for the stop snapshot of a guest of ramMb,
// waiting up to wait, and returns its release (safe to call more than once).
// A small guest, a gate turned off, or a wait that runs out gets a no-op
// release and goes ahead at once.
func acquireStopSnapSlot(sandboxID string, ramMb int, slots chan struct{}, bigMB int, wait time.Duration) func() {
	if cap(slots) == 0 || ramMb < bigMB {
		return func() {}
	}
	t0 := time.Now()
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case slots <- struct{}{}:
	case <-timer.C:
		log.Printf("[host-agent] sandbox %s: no stop-snapshot slot after %s (%d big snapshots at a time); snapshotting without one", sandboxID, wait, cap(slots))
		return func() {}
	}
	if waited := time.Since(t0); waited >= time.Second {
		log.Printf("[host-agent] sandbox %s: waited %s for a stop-snapshot slot (%d MB guest, %d big snapshots at a time)", sandboxID, waited.Round(100*time.Millisecond), ramMb, cap(slots))
	}
	var once sync.Once
	return func() { once.Do(func() { <-slots }) }
}
