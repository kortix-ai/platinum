// Package monoclock stamps instants as int64 nanoseconds on a clock that
// does not step.
//
// time.Now().UnixNano() reads the wall clock, which an NTP correction or a
// host resume steps: an age computed from such a stamp (time.Since(
// time.Unix(0, ns))) shrinks or goes negative after a step back and jumps
// after a step forward, by the size of the step. A Now stamp is the wall
// clock at process start plus the monotonic time since, so the difference of
// two is elapsed time whatever the wall clock does.
//
// A stamp never leaves the process as a number: after a step it is no
// longer the wall-clock time of its instant. What is written to disk or
// reported goes out through Wall (or WallOf), and what is read back comes in
// through FromTime.
//
// The monotonic clock stops while the host is suspended, so stamps then lag
// the wall clock by the suspend, and an age leaves the suspended time out.
// Wall and FromTime convert at the moment they run, so what crosses the
// boundary is still a wall-clock time.
package monoclock

import (
	"sync/atomic"
	"time"
)

var (
	start   = time.Now() // carries the monotonic reading
	startNs = start.UnixNano()
	// For tests: elapsed is time that passed on both clocks (Advance),
	// wallStep how far the wall clock alone has stepped (StepWall), and
	// anchor how far stamps are from this process's own start (Restart).
	elapsed  atomic.Int64
	wallStep atomic.Int64
	anchor   atomic.Int64
)

// Now is the current stamp.
func Now() int64 { return stampAt(time.Now()) }

func stampAt(n time.Time) int64 {
	return startNs + int64(n.Sub(start)) + elapsed.Load() + anchor.Load()
}

// Since is the time elapsed since the stamp ns.
func Since(ns int64) time.Duration { return time.Duration(Now() - ns) }

// Time is the stamp ns as a time.Time to compare with time.Now() (Sub,
// Before, After give elapsed time). It is not a wall-clock time: one that
// is formatted, recorded or sent is WallOf's.
func Time(ns int64) time.Time {
	return start.Add(time.Duration(ns - startNs - elapsed.Load() - anchor.Load()))
}

// Wall is the wall-clock time of the stamp ns: the wall clock now, less the
// time elapsed since ns.
func Wall(ns int64) time.Time {
	n := time.Now()
	return time.Unix(0, wallNs(n)-(stampAt(n)-ns))
}

// WallOf is the wall-clock time of t, a Time or a time.Now() of this
// process; the zero time stays zero.
func WallOf(t time.Time) time.Time {
	if t.IsZero() {
		return t
	}
	n := time.Now()
	return time.Unix(0, wallNs(n)-int64(n.Sub(t)))
}

// FromTime is the stamp of t: for a time.Now() of this process, from its
// monotonic reading; for a wall-clock time (one read from disk or from
// another process), the stamp as long ago as t is on the wall clock now.
func FromTime(t time.Time) int64 {
	if t == t.Round(0) {
		return Now() - (wallNs(time.Now()) - t.UnixNano())
	}
	return Now() - int64(time.Since(t))
}

func wallNs(n time.Time) int64 { return n.UnixNano() + elapsed.Load() + wallStep.Load() }

// Advance makes d pass on both clocks without waiting, for a test; undo
// puts it back. To code that reads time.Now() instead of this package, the
// wall clock seems to have stepped back by d.
func Advance(d time.Duration) (undo func()) {
	elapsed.Add(int64(d))
	return func() { elapsed.Add(-int64(d)) }
}

// StepWall makes the wall clock read as if the host's had stepped by d (an
// NTP correction, a resume), for a test; undo puts it back. Now, Since and
// Time do not move; Wall, WallOf and FromTime of a wall-clock time do.
func StepWall(d time.Duration) (undo func()) {
	wallStep.Add(int64(d))
	return func() { wallStep.Add(-int64(d)) }
}

// Restart makes stamps start over from the wall clock, as in a new process
// (one started after StepWall), for a test; undo puts them back. Stamps
// taken before are then meaningless, as they would be: only what went out
// through Wall survives a restart.
func Restart() (undo func()) {
	n := time.Now()
	d := wallNs(n) - stampAt(n)
	anchor.Add(d)
	return func() { anchor.Add(-d) }
}
