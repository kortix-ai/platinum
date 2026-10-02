package main

import (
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
