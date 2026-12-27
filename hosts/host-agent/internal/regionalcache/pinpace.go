package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Pinned writes are paced, not refused.
//
// A pinned write is a fast-acked volume block: the commit waits for it, and
// a block the L2 does not take is stored to S3 before the ack instead. A
// node that was merely busy (a 503 at its write slots, a write slower than
// the budget, or the short window either opens) failed every pinned write
// at once: the window suppressed them like best-effort fills, so one
// refusal sent the rest of a commit's blocks to S3 before the ack. A pinned
// write now waits out a busy node and asks again (Retry-After, jittered,
// within the caller's ctx). Only a node standing down for being unreachable
// or full fails it at once.
//
// The waiting is bounded apart from the write itself: a pinned write waits
// (for a slot in the gate, a busy window or a Retry-After) at most
// pinQueueBudget from when it was asked. A block that would wait longer is
// stored to S3 before the ack instead, which takes less time than that. A
// queued write gives up at once when the node says it is busy until past
// the write's budget, so a node that refuses everything costs a burst about
// one Retry-After, not a budget per block.
//
// Each node's pinned writes from this host pass a gate of their own
// (pinGate), apart from the fills' per-endpoint bound, so fills cannot
// starve pins of slots. The gate opens one wider per limit writes stored,
// up to pinGateMax (the node's default write workers), and halves on a busy
// answer at most once a second. A node's store write is fsync bound (tens
// of ms each), so the width, not the link, sets how fast a burst of pinned
// writes runs.
const (
	pinGateStart = 8
	pinGateMin   = 2
	pinGateMax   = 32
	// pinQueueBudget bounds how long one pinned write waits without
	// sending (a slot, a busy window, a Retry-After), from when it was
	// asked. The write itself runs under the fill timeout.
	pinQueueBudget = 2 * time.Second
	// pinSlowTries is how many writes of one block in a row may run past
	// the write budget before the block is given up on (sooner once its
	// queue budget is spent).
	pinSlowTries = 3
	// pinProbeWait is how long a pinned write waits for a read probing
	// the node to answer before it looks again.
	pinProbeWait = 50 * time.Millisecond
	// pinSilentAfter is how long a pinned write must have gone without an
	// answer to count against the node. A caller with less time left than
	// this says nothing about it.
	pinSilentAfter = 1500 * time.Millisecond
	// pinSilentPair is how close together two unanswered writes must be to
	// count as one outage.
	pinSilentPair = time.Minute
	// pinDownFor is how long a silent node's pinned writes go to S3 without
	// asking it.
	pinDownFor = 30 * time.Second
	// pinDownProbe is how long the one write that asks again afterwards has
	// before the next may (more than the fill timeout).
	pinDownProbe = 3 * time.Second
	// maxRetryAfter caps a node's Retry-After.
	maxRetryAfter = 5 * time.Second
)

// busyError is a node that refused a write for now (503 or 429).
type busyError struct {
	status     int
	retryAfter time.Duration
}

func (e *busyError) Error() string { return fmt.Sprintf("cache fill returned status %d", e.status) }

// parseRetryAfter reads a Retry-After in seconds (1 s when absent).
func parseRetryAfter(v string) time.Duration {
	n, err := strconv.Atoi(strings.TrimSpace(v))
	if err != nil || n <= 0 {
		return time.Second
	}
	return min(time.Duration(n)*time.Second, maxRetryAfter)
}

// pinGate bounds this host's pinned writes in flight to one node.
// Background pins (PinInBackground: blocks staged ahead of a commit) take
// at most half of it, so a commit's own wave always has the rest.
type pinGate struct {
	mu     sync.Mutex
	max    int
	limit  int
	active int
	bg     int // background pins among active
	stored int // stored since the limit last moved
	cutAt  time.Time
	// busyUntil is when the node's last busy answer (a Retry-After, or a
	// write past the write budget) said to ask again.
	busyUntil time.Time
	wake      chan struct{} // closed when a slot frees or the limit moves
}

func newPinGate(maxWidth int) *pinGate {
	maxWidth = max(maxWidth, 1)
	return &pinGate{max: maxWidth, limit: min(pinGateStart, maxWidth), wake: make(chan struct{})}
}

type pinBackgroundKey struct{}

// PinInBackground marks ctx's pinned writes as background work (blocks
// staged ahead of a commit): they yield the node's gate to a commit's own.
func PinInBackground(ctx context.Context) context.Context {
	return context.WithValue(ctx, pinBackgroundKey{}, true)
}

func pinBackground(ctx context.Context) bool {
	bg, _ := ctx.Value(pinBackgroundKey{}).(bool)
	return bg
}

// errPinQueue: a pinned write found no slot within its queue budget, or
// the node said it is busy until past that budget.
var errPinQueue = fmt.Errorf("%w: no pin slot within the queue budget", errFillSuppressed)

// acquire takes a slot, waiting for one until deadline (zero: no bound).
func (g *pinGate) acquire(ctx context.Context, deadline time.Time) error {
	bg := pinBackground(ctx)
	var expired <-chan time.Time
	if !deadline.IsZero() {
		t := time.NewTimer(time.Until(deadline))
		defer t.Stop()
		expired = t.C
	}
	for {
		g.mu.Lock()
		if g.active < g.limit && (!bg || g.bg < max(g.limit/2, 1)) {
			g.active++
			if bg {
				g.bg++
			}
			g.mu.Unlock()
			return nil
		}
		// The node is busy until past this write's budget: no slot can
		// store the block sooner than S3 would.
		shed := !deadline.IsZero() && g.busyUntil.After(deadline)
		w := g.wake
		g.mu.Unlock()
		if shed {
			return errPinQueue
		}
		select {
		case <-w:
		case <-expired:
			return errPinQueue
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

type pinOutcome int

const (
	pinStored pinOutcome = iota
	pinBusy
	pinOther
)

// release frees a slot. busyFor is, for a busy answer, how long the node
// said to wait.
func (g *pinGate) release(bg bool, now time.Time, o pinOutcome, busyFor time.Duration) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.active--
	if bg {
		g.bg--
	}
	switch o {
	case pinStored:
		if g.stored++; g.stored >= g.limit && g.limit < g.max {
			g.limit++
			g.stored = 0
		}
	case pinBusy:
		if until := now.Add(busyFor); until.After(g.busyUntil) {
			g.busyUntil = until
		}
		if g.cutAt.IsZero() || now.Sub(g.cutAt) >= time.Second {
			g.limit = max(g.limit/2, min(pinGateMin, g.max))
			g.cutAt = now
			g.stored = 0
		}
	}
	close(g.wake)
	g.wake = make(chan struct{})
}

// width is the gate's limit now.
func (g *pinGate) width() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.limit
}

// notePinSilent counts a pinned write that got no answer. The writer often
// has no more time than the write itself (a flush), so its own deadline ends
// it and the fill windows never hear of the node. A frozen node, one that
// takes connections and answers nothing, then cost every flush its full
// budget, block after block.
//
// One such write is not enough: a healthy node has hiccups. It takes a
// second one, sent after the first had already gone unanswered, with no
// write answered in between; the writes one hiccup catches together count
// once. The node then stands down for pinned writes only.
func (e *endpointState) notePinSilent(sent, now time.Time, window func(time.Duration) time.Duration) {
	e.mu.Lock()
	defer e.mu.Unlock()
	switch {
	case !e.pinDownUntil.IsZero(): // the probe, or one sent before the stand-down
		e.pinDownUntil = now.Add(window(pinDownFor))
	case e.pinSilentAt.IsZero() || now.Sub(e.pinSilentAt) > pinSilentPair:
		e.pinSilentAt = now
	case !sent.Before(e.pinSilentAt):
		e.pinDownUntil = now.Add(window(pinDownFor))
	}
}

// noteWriteAnswered: the node answered a write, whatever it said.
func (e *endpointState) noteWriteAnswered() {
	e.mu.Lock()
	e.pinSilentAt, e.pinDownUntil = time.Time{}, time.Time{}
	e.mu.Unlock()
}

// pinWait is how long a pinned write should wait before asking this node,
// and down when the node stands down for a reason waiting does not cure:
// it failed reads, or a fill window for being unreachable or full, or it
// answers no pinned write. After a silent node's window the first caller is
// let through to ask it, and the others stay away until it is answered.
func (e *endpointState) pinWait(now time.Time) (wait time.Duration, down bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if now.Before(e.pinDownUntil) {
		return 0, true
	}
	if now.Before(e.openUntil) {
		// Reads slower than their budget, a window or two: busy. Longer
		// (the windows double), or reads that failed: down.
		if e.readOpenSlow && e.slowOpens <= 2 {
			return e.openUntil.Sub(now), false
		}
		return 0, true
	}
	if now.Before(e.fillOpenUntil) {
		if !e.fillOpenBusy {
			return 0, true
		}
		return e.fillOpenUntil.Sub(now), false
	}
	if e.probing {
		// A read probes the node after its circuit's window: the pin asks
		// once the probe has answered.
		return pinProbeWait, false
	}
	if !e.pinDownUntil.IsZero() {
		e.pinDownUntil = now.Add(pinDownProbe)
	}
	return 0, false
}

// PutPinned is PutProducer for a volume block acknowledged before its S3
// copy exists: the node keeps it from eviction until until (or Unpin). It
// returns the node written to. A busy node is waited out, within
// pinQueueBudget (see above).
func (c *Client) PutPinned(ctx context.Context, sha string, encoded []byte, until time.Time) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := c.ctx.Err(); err != nil {
		return "", ErrUnavailable
	}
	if !validSHA(sha) {
		return "", fmt.Errorf("invalid chunk sha")
	}
	if len(encoded) == 0 || int64(len(encoded)) > c.maxBlobBytes {
		return "", fmt.Errorf("invalid encoded chunk size %d", len(encoded))
	}
	order := c.order(sha)
	if len(order) == 0 {
		return "", ErrUnavailable
	}
	// A pinned block stays on its owner: PutPinned reports and Unpin
	// addresses the owner.
	ep := order[0]
	err := c.putPinnedTo(ctx, ep, fillRequest{sha: sha, blob: encoded, pinUntil: until.Unix(), class: c.classFor(ctx)})
	c.recordFillOutcome(err)
	if err != nil {
		return "", err
	}
	return ep.base.String(), nil
}

func (c *Client) putPinnedTo(ctx context.Context, ep *endpointState, fill fillRequest) error {
	// waited is the time spent not sending, against pinQueueBudget; the
	// writes themselves run under the fill timeout, apart from it. A slow
	// write is asked again only within the budget from the start.
	start, waited := time.Now(), time.Duration(0)
	// pause waits d, or returns last when that passes the budget.
	pause := func(d time.Duration, last error) error {
		if waited+d > pinQueueBudget {
			return last
		}
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-t.C:
			waited += d
			return nil
		case <-ctx.Done():
			return ctx.Err()
		case <-c.ctx.Done():
			return ErrUnavailable
		}
	}
	bg := pinBackground(ctx)
	last := error(fmt.Errorf("%w: node %s stayed busy", errFillSuppressed, ep.base.Host))
	unconfirmed, slow := 0, 0
	for {
		if c.ctx.Err() != nil {
			return ErrUnavailable
		}
		wait, down := ep.pinWait(time.Now())
		if down {
			return fmt.Errorf("%w: node %s is standing down", errFillSuppressed, ep.base.Host)
		}
		if wait > 0 {
			c.metrics.pinWaits.Add(1)
			if err := pause(wait, last); err != nil {
				return err
			}
			continue
		}
		t0 := time.Now()
		err := ep.pins.acquire(ctx, t0.Add(pinQueueBudget-waited))
		waited += time.Since(t0)
		if err != nil {
			if errors.Is(err, errPinQueue) {
				c.metrics.pinWaits.Add(1)
				return fmt.Errorf("%w (node %s)", err, ep.base.Host)
			}
			return err
		}
		actx, cancel := context.WithTimeout(ctx, c.fillTimeout)
		err = c.send(ctx, actx, ep, fill)
		cancel()
		var busy *busyError
		switch {
		case err == nil:
			ep.pins.release(bg, time.Now(), pinStored, 0)
			ep.fillSuccess()
			return nil
		case ctx.Err() != nil:
			ep.pins.release(bg, time.Now(), pinOther, 0)
			return ctx.Err()
		case errors.As(err, &busy):
			ep.pins.release(bg, time.Now(), pinBusy, busy.retryAfter)
			c.metrics.pinWaits.Add(1)
			last = err
			if err := pause(c.window(busy.retryAfter), err); err != nil {
				return err
			}
		case errors.Is(err, context.DeadlineExceeded):
			// Slower than the write budget: busy, asked again at once (the
			// node's own window, if three in a row opened one, is waited
			// out above). A node that answers none of pinSlowTries is not
			// busy but gone: the block goes to S3 before the ack.
			ep.pins.release(bg, time.Now(), pinBusy, defaultFillSlowOpenFor)
			c.metrics.pinWaits.Add(1)
			last = err
			if slow++; slow >= pinSlowTries || time.Since(start) > pinQueueBudget {
				return err
			}
		case errors.Is(err, errPinUnconfirmed):
			// An older node coalesced the write onto another in flight: by
			// the next ask that one has landed (204) or failed and this one
			// stores its own bytes (201). Only a stored block counts.
			ep.pins.release(bg, time.Now(), pinOther, 0)
			if unconfirmed++; unconfirmed >= pinConfirmAttempts {
				return err
			}
			if err := pause(time.Duration(unconfirmed)*pinConfirmBackoff, err); err != nil {
				return err
			}
		default:
			ep.pins.release(bg, time.Now(), pinOther, 0)
			return err
		}
	}
}
