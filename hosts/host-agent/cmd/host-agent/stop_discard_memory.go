package main

import "sync"

// ── a stop the caller asked to take without memory ─────────────────────────
//
// POST /v1/sandboxes/:id/stop {"memory":"discard"} (sandbox.stop discardMemory):
// stop disk-only, so the next start cold-boots the kept disk. It is for a box
// whose own memory is the problem: a workload that filled RAM and swap, or a
// wedged process. A memory image would bring that state back on every start
// (prod 2026-11-28: 40 runaway processes came back on each start of one box for
// two days, because each stop saved them and each start resumed them).

// stopDiscardHints holds the control plane's word for the stop in flight;
// consumed by the stop that reads it, like stopHungHints.
var stopDiscardHints sync.Map // sandbox id -> true

func noteStopDiscardMemory(sandboxID string, discard bool) {
	if discard {
		stopDiscardHints.Store(sandboxID, true)
	} else {
		stopDiscardHints.Delete(sandboxID)
	}
}

// stopDiscardsMemory reports, once per stop, whether its caller asked for no
// memory image.
func stopDiscardsMemory(sandboxID string) bool {
	_, asked := stopDiscardHints.LoadAndDelete(sandboxID)
	return asked
}

// ── a stop that keeps a warm fork's memory ─────────────────────────────────
//
// sandbox.stop keepForkMemory: the control plane asks that a warm fork (a
// restore_clone, the jail with snap/) stop like any other VM, with a memory
// image, instead of disk-only. Without it every paused browser lost Chromium
// and its open tabs, and its resume was a cold boot (~4 s on Dev 2026-12-03).
//
// Disk-only was the answer to 2026-06-10, when 3 of 3 fork re-snapshots came
// back broken: that CH build had no background prefault, the host waited 2 s
// for it, gave up silently and photographed mostly-unfaulted RAM (29f017a10,
// e19142573, 8119674f0). Today's CH prefaults in the background and logs
// "prefault done" only on success, clones run with -v, and the snapshot-safety
// gate in pauseAndSave refuses to snapshot an ondemand session until that line
// is there, falling back to disk-only otherwise. A restore_clone session is the
// same ondemand restore as a stop-snap resume, so it goes through that gate.
var stopKeepForkHints sync.Map // sandbox id -> true

func noteStopKeepForkMemory(sandboxID string, keep bool) {
	if keep {
		stopKeepForkHints.Store(sandboxID, true)
	} else {
		stopKeepForkHints.Delete(sandboxID)
	}
}

// stopKeepsForkMemory reports, once per stop, whether its caller asked a warm
// fork to keep its memory.
func stopKeepsForkMemory(sandboxID string) bool {
	_, asked := stopKeepForkHints.LoadAndDelete(sandboxID)
	return asked
}
