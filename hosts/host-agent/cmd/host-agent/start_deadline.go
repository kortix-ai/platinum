package main

import (
	"errors"
	"log"
	"time"
)

// A start that waited out the control plane's deadline must not run.
//
// sandbox.start takes the sandbox's snapshot-lifecycle fence, and a stop,
// upload, transfer or restore of the same sandbox can hold that fence far longer
// than the start's visibility timeout. Prod 2026-10-15 on .125: a start received
// at 12:09 queued behind a 45-min sandbox.transfer, the control plane failed it
// at ~5 min, and when the transfer gave up at 12:32:59 the start ran anyway and
// resumed the box at 12:33:06: a running VM the control plane had written off as
// failed (research_notes/autoeng-loop/start-hangs-0216.md, cause 2).
//
// The deadline is the control plane reaper's: visibility_timeout_s counted from
// when this host received the command. That is never later than the reaper's own
// (picked_at <= receipt, and a redelivery only moves picked_at later), and it is a
// duration on this host's monotonic clock, so skew does not enter. Same reasoning
// as offloadUploadDeadline.

// cmdExecDeadline is the instant after which the control plane has already
// failed command c. ok is false when c carries no deadline: an older control
// plane, or a command that did not arrive through the poll loop.
func cmdExecDeadline(c hostCommand) (time.Time, bool) {
	if c.VisibilityTimeoutS == nil || *c.VisibilityTimeoutS <= 0 || c.receivedAt.IsZero() {
		return time.Time{}, false
	}
	return c.receivedAt.Add(time.Duration(*c.VisibilityTimeoutS) * time.Second), true
}

// errStartDeadlineSpent is the whole message on purpose (the page groups by
// message); the durations go to the journal.
var errStartDeadlineSpent = errors.New("expired: the control plane's deadline for this start passed while it waited behind another operation of this sandbox; not executed")

// startDeadlineSpent is checked the moment a start gets the lifecycle fence,
// before it touches the VM. nil when there is time left or no deadline.
func startDeadlineSpent(sandboxID string, deadline time.Time, waitedSince, now time.Time) error {
	if deadline.IsZero() || now.Before(deadline) {
		return nil
	}
	log.Printf("[host-agent] sandbox %s: start refused as expired — got the lifecycle fence %s after asking, %s past the control plane's deadline",
		sandboxID, now.Sub(waitedSince).Round(time.Second), now.Sub(deadline).Round(time.Second))
	return errStartDeadlineSpent
}
