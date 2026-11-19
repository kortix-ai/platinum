package volgw

import (
	"context"
	"errors"
	"fmt"
	"sync/atomic"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/volimg"
)

// MergeLease is how long a merge may run: the control plane's deadline,
// renewed for as long as the merge keeps making progress.
//
// The deadline is the control plane's guess from the side commits' size. A
// merge onto a large head, or one that compares many files with head, can
// outrun it while healthy: killed there (the kill reads "volfs stat: helper
// stopped by the host" at whatever the apply touched next), it was retried
// from the start, and every new job of the volume began at the same deadline
// again. Renewed on progress, a merge runs as long as its work takes; one
// that stops moving (a stalled helper or store) still ends one window after
// its last progress, and the control plane retries it with a longer one.
type MergeLease struct {
	// Until is the control plane's deadline for the run as it was sent.
	Until time.Time
	// Window is the run's visibility timeout: each renewal asks for this
	// much more from the moment it is sent.
	Window time.Duration
	// Extend asks the control plane to hold the merge for d more from now,
	// and returns what it granted (less near its cap). ErrLeaseLost: it no
	// longer holds this merge. ErrLeaseUnsupported: it cannot extend one
	// (an older control plane); the run keeps its deadline.
	Extend func(ctx context.Context, d time.Duration) (time.Duration, error)
}

var (
	// ErrLeaseLost: the control plane no longer holds the merge (it was
	// reaped or finished), so nothing it lands would be taken.
	ErrLeaseLost = errors.New("volgw: the control plane no longer holds this merge")
	// ErrLeaseUnsupported: the control plane has no way to extend a merge.
	ErrLeaseUnsupported = errors.New("volgw: the control plane cannot extend a merge")
)

// leaseTick bounds how often a lease checks for progress and renews.
var leaseTick = struct{ min, max time.Duration }{5 * time.Second, 2 * time.Minute}

// runLease runs ctx under l: it ends one window after the merge's last
// renewal, with a cause that names the control plane's deadline (the control
// plane gives the retry more time on it). progress is what the merge calls
// for each step it completes; storage requests under the returned context
// count too.
func runLease(parent context.Context, l *MergeLease, logf func(string, ...any), what string) (ctx context.Context, progress func(), stop func()) {
	var n atomic.Int64
	progress = func() { n.Add(1) }
	cctx, cancel := context.WithCancelCause(parent)
	ctx = volimg.WithProgress(cctx, progress)
	done := make(chan struct{})
	every := min(max(l.Window/4, leaseTick.min), leaseTick.max)
	windowS := int(l.Window / time.Second)
	go func() {
		until := l.Until
		seen := int64(0)
		renewed, extendOK := 0, l.Extend != nil
		lastMove := time.Now()
		for {
			wait := min(every, time.Until(until))
			if wait > 0 {
				select {
				case <-done:
					return
				case <-cctx.Done():
					return
				case <-time.After(wait):
				}
			}
			if p := n.Load(); p != seen {
				seen, lastMove = p, time.Now()
				if extendOK {
					sent := time.Now()
					// Never waits past the deadline the run has: a control
					// plane slow to answer must not keep it running beyond.
					ectx, ecancel := context.WithDeadline(cctx, until)
					got, err := l.Extend(ectx, l.Window)
					ecancel()
					switch {
					case err == nil:
						if t := sent.Add(got); t.After(until) {
							until = t
						}
						renewed++
					case errors.Is(err, ErrLeaseLost):
						cancel(fmt.Errorf("%w (after %d renewal(s)): %w", ErrLeaseLost, renewed, context.Canceled))
						return
					case errors.Is(err, ErrLeaseUnsupported):
						extendOK = false
					default:
						// Not renewed: the run keeps the deadline it has, and
						// the next tick asks again.
						logf("[volgw] %s: extend: %v", what, err)
					}
				}
			}
			if !time.Now().Before(until) {
				cancel(fmt.Errorf("merge ran past the control plane's %ds deadline (renewed %d time(s); last progress %s ago): %w",
					windowS, renewed, time.Since(lastMove).Round(time.Second), context.DeadlineExceeded))
				return
			}
		}
	}()
	return ctx, progress, func() {
		close(done)
		cancel(nil)
	}
}
