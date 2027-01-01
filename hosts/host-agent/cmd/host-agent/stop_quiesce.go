package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"
)

// THE 2026-09-17 WEDGED RESUME (prod ams-3, sbx_01M2KN2VK51…).
//
// A stop takes a memory snapshot of a running guest. CH v52 saves the virtio
// block queue as the guest sees it, but a request the backend had accepted and
// not yet completed is gone: the restored guest waits for a completion nobody
// will ever deliver. That guest resumed at 03:04Z, answered every readiness and
// health ping, and never wrote to its disk again — the customer's agent sat in
// submit_bio_wait for 12 hours, `sync` and fs_freeze hung, every hourly backup
// was an unfrozen capture the integrity gate refused, and the box had no
// off-host copy until backup_stale paged. The wedge gate before the snapshot
// (mountpoint pileup, D >= 50) looks for a different disease and passed it,
// and the 05:05Z stop then photographed the wedge into the next resume.
//
// The fix is the one the backup path already uses for the same reason: freeze
// the root filesystem across the thing that has to be consistent. FIFREEZE
// waits for in-flight writes and the journal commit, then blocks new writers,
// so the pause finds the block queue EMPTY. The resume thaws it; if no one
// does, the guest's own watchdog thaws after stopFreezeHoldMs.
//
// And a freeze that does not complete is the same wedge, already present: that
// guest gets a disk-only stop, which is the cold boot that clears it, not a
// memory image that preserves it for the next resume.

// stopFreezeHoldMs is the ceiling the guest agent enforces (invm-agent
// freezeMaxHold). The freeze is meant to be held only across pause+snapshot,
// which is milliseconds; the hold is the guest's guarantee to itself, not ours.
const stopFreezeHoldMs = 60_000

// stopFreezeRPCTimeout bounds one fs_freeze round trip. A healthy guest under
// heavy write load freezes in well under a second; ten seconds of not answering
// is a guest whose I/O is not going to drain.
const stopFreezeRPCTimeout = 10 * time.Second

type stopQuiesce int

const (
	stopQuiesceFrozen      stopQuiesce = iota // freeze held: the snapshot is I/O-quiescent
	stopQuiesceUnsupported                    // guest agent predates fs_freeze: synced, snapshot as before
	stopQuiesceRefused                        // the freeze did not complete: guest I/O cannot drain — disk-only
)

func (q stopQuiesce) String() string {
	switch q {
	case stopQuiesceFrozen:
		return "frozen"
	case stopQuiesceUnsupported:
		return "unsupported"
	default:
		return "refused"
	}
}

// classifyStopFreeze turns the fs_freeze RPC's outcome into the stop's verdict.
// Only a guest that does not KNOW the op keeps the old behaviour; a guest that
// knows it and could not do it is reporting the wedge this gate exists for.
func classifyStopFreeze(err error) stopQuiesce {
	if err == nil {
		return stopQuiesceFrozen
	}
	if strings.Contains(err.Error(), "unknown op") {
		return stopQuiesceUnsupported
	}
	return stopQuiesceRefused
}

func freezeGuestForStopSnapshot(sandboxID string) (stopQuiesce, error) {
	return freezeGuestForStopSnapshotWith(
		func(payload map[string]any) error { return guestFsFreezeOp(sandboxID, payload, stopFreezeRPCTimeout) },
		func() { _, _ = guestExec(sandboxID, []string{"sh", "-c", "sync"}, stopFreezeRPCTimeout) },
		time.Sleep,
	)
}

// freezeGuestForStopSnapshotWith is the testable core: send the freeze, wait out
// a backup that happens to hold it (the backup's hold is freezeHoldMs = 15 s;
// five tries four seconds apart outlast it), and fall back to a plain sync for
// a guest agent that has no fs_freeze at all.
func freezeGuestForStopSnapshotWith(send func(map[string]any) error, sync func(), sleep func(time.Duration)) (stopQuiesce, error) {
	var err error
	for attempt := 0; attempt < 5; attempt++ {
		err = send(map[string]any{"op": "fs_freeze", "freeze_timeout_ms": stopFreezeHoldMs})
		if err == nil || !strings.Contains(err.Error(), "already frozen") {
			break
		}
		sleep(4 * time.Second)
	}
	verdict := classifyStopFreeze(err)
	if verdict == stopQuiesceUnsupported {
		sync()
	}
	return verdict, err
}

func thawGuestFS(sandboxID string) error {
	return guestFsFreezeOp(sandboxID, map[string]any{"op": "fs_thaw"}, 5*time.Second)
}

// ── PRE-FLUSH: A SLOW GUEST IS NOT A WEDGED ONE (2026-10-17) ─────────────────
//
// FIFREEZE returns only after the filesystem has flushed every dirty page, and the
// freeze RPC above is bounded at stopFreezeRPCTimeout (10 s). So the verdict
// "refused" — the disk-only stop that DISCARDS THE GUEST'S RAM — was handed to any
// guest whose dirty data took more than ten seconds to reach the host disk, not
// only to guests whose block I/O is dead. On prod, in the 7 days to 2026-10-17,
// 227 stops across the five EU hosts lost their RAM this way, most of them with
// "read unix @->…/vsock.sock: i/o timeout" (the 10 s read); 125 fell on 2026-10-13,
// the disk-I/O incident day. At those stops the host's iowait ran about twice its
// median while its CPU was mostly not saturated (sar, 10-min samples): a
// flush-speed problem, not a wedge. On a quiet NVMe host the same kind of guest
// freezes inside the budget: Dev, 1.5 GB dirty, stop 10.8 s, RAM kept.
//
// The fix keeps the gate and gives it the right input. Before the freeze, flush
// with a plain `sync` while the guest is still running, and watch the guest's
// Dirty+Writeback while it does: a sync that is making progress is a slow guest
// and is waited for (bounded, stopPreflushMax); a sync that makes NO progress for
// stopPreflushStall is the dead-I/O guest the gate exists for, and is abandoned
// quickly so that guest still gets its disk-only stop without a long wait. The
// freeze that follows then has only what was written since to flush, which fits
// the 10 s RPC again. Nothing changes in the guest: this works on every template.
//
// Budget: the control plane holds a stop for the prefault budget plus
// STOP_WORK_SLACK_S (120 s, hostCommandPolicy.ts); stopPreflushMax (60 s) fits
// inside the slack with room for the freeze, pause and snapshot.
const (
	stopPreflushMax       = 60 * time.Second
	stopPreflushStall     = 6 * time.Second
	stopPreflushPoll      = 1 * time.Second
	stopPreflushThreshold = int64(128 << 20) // below this much dirty+writeback the freeze flushes it in time
	stopPreflushProgress  = int64(8 << 20)   // a drop of at least this much between polls is progress
)

type stopPreflush struct {
	Outcome     string // "skipped" | "flushed" | "stalled" | "timeout" | "unreadable"
	DirtyBefore int64
	DirtyAfter  int64
	Elapsed     time.Duration
}

// preflushGuestForStopWith is the testable core. dirty reports the guest's
// Dirty+Writeback bytes; startSync begins a guest `sync` and returns a channel that
// receives its result. It never fails the stop: the freeze below still decides.
func preflushGuestForStopWith(dirty func() (int64, error), startSync func() <-chan error,
	now func() time.Time, sleep func(time.Duration)) stopPreflush {
	t0 := now()
	before, err := dirty()
	if err != nil {
		return stopPreflush{Outcome: "unreadable", Elapsed: now().Sub(t0)}
	}
	if before < stopPreflushThreshold {
		return stopPreflush{Outcome: "skipped", DirtyBefore: before, DirtyAfter: before, Elapsed: now().Sub(t0)}
	}
	done := startSync()
	last, lastProgress, misses := before, now(), 0
	for {
		select {
		case <-done:
			after, _ := dirty()
			return stopPreflush{Outcome: "flushed", DirtyBefore: before, DirtyAfter: after, Elapsed: now().Sub(t0)}
		default:
		}
		if now().Sub(t0) >= stopPreflushMax {
			return stopPreflush{Outcome: "timeout", DirtyBefore: before, DirtyAfter: last, Elapsed: now().Sub(t0)}
		}
		sleep(stopPreflushPoll)
		cur, derr := dirty()
		if derr != nil {
			// One slow read is the CPU-saturated host this exists for: no verdict on it. Two in a
			// row is an agent that stopped answering; the freeze decides that guest.
			if misses++; misses >= 2 {
				return stopPreflush{Outcome: "unreadable", DirtyBefore: before, DirtyAfter: last, Elapsed: now().Sub(t0)}
			}
			continue
		}
		misses = 0
		if last-cur >= stopPreflushProgress {
			lastProgress = now()
		}
		last = cur
		if now().Sub(lastProgress) >= stopPreflushStall {
			return stopPreflush{Outcome: "stalled", DirtyBefore: before, DirtyAfter: last, Elapsed: now().Sub(t0)}
		}
	}
}

// guestDirtyBytes reads Dirty+Writeback from the guest's /proc/meminfo.
func guestDirtyBytes(sandboxID string) (int64, error) {
	res, err := guestExec(sandboxID, []string{"sh", "-c", "awk '/^(Dirty|Writeback):/{s+=$2} END{print s+0}' /proc/meminfo"}, 5*time.Second)
	if err != nil {
		return 0, err
	}
	m, _ := res.(map[string]any)
	out, _ := m["stdout"].(string)
	kb, perr := strconv.ParseInt(strings.TrimSpace(out), 10, 64)
	if perr != nil {
		return 0, fmt.Errorf("parse guest dirty kB %q: %w", strings.TrimSpace(out), perr)
	}
	return kb * 1024, nil
}

func preflushGuestForStop(sandboxID string) stopPreflush {
	return preflushGuestForStopWith(
		func() (int64, error) { return guestDirtyBytes(sandboxID) },
		func() <-chan error {
			ch := make(chan error, 1)
			go func() {
				_, err := guestExec(sandboxID, []string{"sh", "-c", "sync"}, stopPreflushMax)
				ch <- err
			}()
			return ch
		},
		time.Now, time.Sleep,
	)
}
