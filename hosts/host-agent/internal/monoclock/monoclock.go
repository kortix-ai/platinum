// Package monoclock stamps instants as int64 unix nanoseconds that do not
// step.
//
// time.Now().UnixNano() reads the wall clock, which an NTP correction or a
// host resume steps: an age computed from such a stamp (time.Since(
// time.Unix(0, ns))) shrinks or goes negative after a step back and jumps
// after a step forward, by the size of the step. A Now stamp is the wall
// clock at process start plus the monotonic time since, so the difference of
// two is elapsed time whatever the wall clock does, and it still reads as a
// unix time where one is logged, kept in a record or reported.
//
// A stamp made and compared in this process belongs here. A time read back
// from disk or from another process is a wall-clock time, and FromTime makes
// it a stamp.
package monoclock

import (
	"sync/atomic"
	"time"
)

var (
	start   = time.Now() // carries the monotonic reading
	startNs = start.UnixNano()
	// wallStep is how far the wall clock has stepped since start, for tests
	// (StepWall). Now never reads it: that is the point.
	wallStep atomic.Int64
)

// Now is the current stamp.
func Now() int64 { return startNs + int64(time.Since(start)) }

// Since is the time elapsed since the stamp ns.
func Since(ns int64) time.Duration { return time.Duration(Now() - ns) }

// Time is the stamp ns as a time.Time with a monotonic reading, so that its
// Sub, Before and After against time.Now() are elapsed time too. Its
// UnixNano is ns.
func Time(ns int64) time.Time { return start.Add(time.Duration(ns - startNs)) }

// FromTime is the stamp of t: exact for a time.Now() of this process, and
// for a wall-clock time (one read from disk or from another process) the
// stamp that is as long ago as t is on the wall clock now.
func FromTime(t time.Time) int64 {
	if t == t.Round(0) {
		// No monotonic reading: elapsed on the wall clock.
		return Now() - int64(time.Since(t)) - wallStep.Load()
	}
	return Now() - int64(time.Since(t))
}

// StepWall makes the wall clock read as if the host's had stepped by d (an
// NTP correction, a resume), for a test; undo puts it back. Now, Since and
// Time do not move; FromTime of a wall-clock time does.
func StepWall(d time.Duration) (undo func()) {
	wallStep.Add(int64(d))
	return func() { wallStep.Add(-int64(d)) }
}
