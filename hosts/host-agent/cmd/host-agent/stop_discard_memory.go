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
