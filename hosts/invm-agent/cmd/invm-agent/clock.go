package main

import (
	"fmt"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// clock_set: set the guest's wall clock to the host's, natively.
//
// The host used to do this on every resume by exec'ing `sh -lc` with busybox
// `date -s @<seconds>`: ~223 ms mean on prod (2026-10-16, a login shell plus
// three date processes) on the synchronous resume path, whole seconds only (a
// resumed guest landed up to 1 s behind), and a template whose login profile
// prints anything broke the output parse. This op is one clock_settime(2) with
// nanoseconds, done before the reply is written.
//
// Request: unix_ns (the host's time, already corrected by the host for the
// one-way delay it measured), min_drift_ns (0 = always set; the periodic pass
// sends 2 s so an in-sync guest is left alone). Reply: the guest's readings
// before and after, in ns, and whether it stepped.

// clockBackstepMinNs is the smallest amount the op will step a guest clock
// BACKWARD. A resumed guest is always behind (its clock froze at the stop), so
// forward steps are the normal case and are always taken. A guest slightly
// AHEAD of the host is better left alone than knocked back a few ms: software
// in the guest reads the wall clock for timestamps and a backward step can
// reorder them. Past a second the guest is simply wrong, and it is corrected.
const clockBackstepMinNs = int64(time.Second)

// clockDecision is the pure core of clock_set: given the guest's reading, the
// target and the request's min drift, whether to step.
func clockDecision(guestNs, targetNs, minDriftNs int64) (step bool, why string) {
	d := targetNs - guestNs // > 0: the guest is behind
	abs := d
	if abs < 0 {
		abs = -abs
	}
	if minDriftNs > 0 && abs < minDriftNs {
		return false, "within min_drift"
	}
	if d < 0 && abs < clockBackstepMinNs {
		return false, "guest ahead by less than the backstep floor"
	}
	return true, ""
}

// settime is a seam for tests; prod sets CLOCK_REALTIME. A raw syscall: the
// x/sys this module pins (v0.8.0) predates unix.ClockSettime, and bumping a
// dependency of the binary inside every guest for one call is not worth it.
var settime = func(ns int64) error {
	ts := unix.NsecToTimespec(ns)
	if _, _, e := unix.Syscall(unix.SYS_CLOCK_SETTIME, uintptr(unix.CLOCK_REALTIME), uintptr(unsafe.Pointer(&ts)), 0); e != 0 {
		return e
	}
	return nil
}

func doClockSet(r req) resp {
	if r.UnixNs <= 0 {
		return resp{OK: false, Error: "clock_set: unix_ns required"}
	}
	before := time.Now().UnixNano()
	step, why := clockDecision(before, r.UnixNs, r.MinDriftNs)
	if step {
		// Carry the target forward by the microseconds this handler already
		// spent, so the set lands on the host's "now", not on the moment the
		// request was parsed.
		if err := settime(r.UnixNs + (time.Now().UnixNano() - before)); err != nil {
			return resp{OK: false, Error: fmt.Sprintf("clock_set: %v", err), ClockBeforeNs: before}
		}
	}
	out := resp{OK: true, ClockBeforeNs: before, ClockAfterNs: time.Now().UnixNano(), ClockStepped: boolPtr(step)}
	if !step {
		out.Error = why // informational on an OK reply: why nothing changed
	}
	return out
}
