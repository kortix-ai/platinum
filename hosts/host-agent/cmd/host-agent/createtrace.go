package main

import (
	"sync"
	"time"
)

// The start trace of one sandbox.create, on this host's clock: when the
// command reached the handler, the template materialize, each CH launch, the
// guest's first vsock answer and its ready ping, and the moment the create
// was done. It goes back to the control plane in the create's own completion
// (result.trace), so it costs no request of its own; the control plane files
// it under the runner job's start trace (apps/api/src/runners/trace.ts),
// with this host's clock offset bounded by the command's picked and finished
// times on its own clock.
//
// A mark is a map write under a mutex: cheap enough to be always on. Marks
// outside a create (a sandbox with no trace open) are dropped.

type createTrace struct {
	mu       sync.Mutex
	marks    map[string]int64 // name -> unix microseconds, host clock
	attempts int
	dials    int
}

var createTraces sync.Map // sandbox id -> *createTrace

// traceCreateBegin opens the trace of a create, its first mark "recv" at `at`.
func traceCreateBegin(sandboxID string, at time.Time) {
	t := &createTrace{marks: map[string]int64{"recv": at.UnixMicro()}}
	createTraces.Store(sandboxID, t)
}

// traceMark records `name` now for a create in progress (the last write wins:
// a relaunched boot's marks are its last attempt's).
func traceMark(sandboxID, name string) {
	traceMarkAt(sandboxID, name, time.Now())
}

func traceMarkAt(sandboxID, name string, at time.Time) {
	v, ok := createTraces.Load(sandboxID)
	if !ok {
		return
	}
	t := v.(*createTrace)
	t.mu.Lock()
	t.marks[name] = at.UnixMicro()
	t.mu.Unlock()
}

// traceAttempt notes one boot attempt and the vsock dials its ready wait took.
func traceAttempt(sandboxID string, dials int) {
	v, ok := createTraces.Load(sandboxID)
	if !ok {
		return
	}
	t := v.(*createTrace)
	t.mu.Lock()
	t.attempts++
	t.dials += dials
	t.mu.Unlock()
}

// traceCreateEnd closes the create's trace and returns it for the
// completion's result, or nil when none was open.
func traceCreateEnd(sandboxID string) map[string]any {
	v, ok := createTraces.LoadAndDelete(sandboxID)
	if !ok {
		return nil
	}
	t := v.(*createTrace)
	t.mu.Lock()
	defer t.mu.Unlock()
	marks := make(map[string]int64, len(t.marks))
	for k, m := range t.marks {
		marks[k] = m
	}
	return map[string]any{"v": 1, "clock": "host", "marks": marks, "attempts": t.attempts, "dials": t.dials}
}
