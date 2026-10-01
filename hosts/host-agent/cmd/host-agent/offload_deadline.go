package main

import (
	"context"
	"errors"
	"log"
	"sync"
	"time"
)

// offloadCompletionMargin is kept free after an offload upload (sandbox.backup,
// sandbox.archive) for the completion POST (four attempts of up to 30 s each,
// plus backoff) and the staging cleanup. Mirrors OFFLOAD_COMPLETION_MARGIN_S in
// apps/api/src/hostCommandPolicy.ts.
const offloadCompletionMargin = 3 * time.Minute

// offloadUploadDeadline is the instant an offload upload must be finished by
// for this command to report before the control plane's reaper declares it
// dead. ok is false when the command carries no deadline to honour: an older
// control plane that does not return visibility_timeout_s, or a command that
// did not arrive through the poll loop.
//
// WHY THE HOST NEEDS IT. The control plane sizes visibility_timeout_s at
// enqueue from what it knows then (the last object and the rootfs ceiling),
// and the host sizes its upload budget (s3.UploadBudget) from the object it is
// about to send. Nothing bounds the staging in between (the per-sandbox staging
// lock, the archive slot, clone, tar and zstd), so without this the upload can
// still be running when the reaper marks the command failed and re-enqueues
// it: a duplicate queued behind a healthy upload, and after three reaps a
// running sandbox in backup backoff with no off-host copy.
//
// Measured from receivedAt rather than the control plane's picked_at: the host
// receives a command no earlier than it was picked, and a redelivery only moves
// picked_at later, so this deadline is never later than the reaper's. It is a
// duration on this host's monotonic clock, so clock skew does not enter.
func offloadUploadDeadline(c hostCommand) (time.Time, bool) {
	if c.VisibilityTimeoutS == nil || *c.VisibilityTimeoutS <= 0 || c.receivedAt.IsZero() {
		return time.Time{}, false
	}
	return c.receivedAt.Add(time.Duration(*c.VisibilityTimeoutS)*time.Second - offloadCompletionMargin), true
}

// errOffloadWindowSpent is the whole message on purpose. The durations that
// explain one occurrence go to the journal, not into the error: the page groups
// by message, and prod 2026-09-23 paged once per failure (~1,500 in a few hours)
// because every "staging took 2h19m56s" was a new error.
var errOffloadWindowSpent = errors.New("no time left to upload inside the control plane's deadline; the next due cycle retries")

// offloadWindowSpent returns errOffloadWindowSpent once the upload deadline has
// passed, and logs by how much. nil when there is time left or no deadline.
func offloadWindowSpent(c hostCommand, now time.Time) error {
	deadline, ok := offloadUploadDeadline(c)
	if !ok || now.Before(deadline) {
		return nil
	}
	log.Printf("[host-agent] cmd %s op=%s: offload window spent — %s since receipt of a %ds deadline, %s reserved to report",
		c.ID, c.Op, now.Sub(c.receivedAt).Round(time.Second), *c.VisibilityTimeoutS, offloadCompletionMargin)
	return errOffloadWindowSpent
}

// offloadExpiredOnSlot is checked the moment an offload gets its archive slot,
// BEFORE the clone and tar. A command that waited out its whole window in the
// slot queue can only be refused at upload time, so staging it first spends
// minutes of a slot the commands behind it are waiting for. Prod 2026-09-23:
// ~300 such commands per host, each tarring ~2 min and then discarding it, held
// the backlog - and every backup queued behind it - for hours.
func offloadExpiredOnSlot(c hostCommand) error {
	return offloadWindowSpent(c, time.Now())
}

// offloadUploadContext bounds an offload upload by offloadUploadDeadline. The
// upload's own size-derived budget still applies inside it (s3.Client.Upload
// takes the earlier of the two). When staging has already consumed the window
// it refuses before a byte is sent: a clean failure the next due cycle retries,
// instead of an upload the reaper will declare dead mid-flight.
func offloadUploadContext(c hostCommand, now time.Time) (context.Context, context.CancelFunc, error) {
	deadline, ok := offloadUploadDeadline(c)
	if !ok {
		ctx, cancel := context.WithCancel(context.Background())
		return ctx, cancel, nil
	}
	if err := offloadWindowSpent(c, now); err != nil {
		return nil, nil, err
	}
	ctx, cancel := context.WithDeadline(context.Background(), deadline)
	// The volume daemon backs off to a share of the bucket's request budget
	// while a deadline-bound upload runs.
	release := volUploadPressure()
	var once sync.Once
	return ctx, func() { cancel(); once.Do(release) }, nil
}
