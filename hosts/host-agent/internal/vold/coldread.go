//go:build linux

package vold

import (
	"fmt"
	"log"
	"math/bits"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// Cold read metric. What a sandbox feels of a cold volume is its guest's
// reads waiting on blocks that are not on this host, and the wait that
// matters is the one at the start. So a fresh mount measures those waits for
// coldReadWindow after its first guest read and writes one journal line:
//
//	[vold] vm_x/g1 cold_read root=true window_s=60 reads=12 wait_ms=850
//	  p50_ms=6.4 p95_ms=220.2 max_ms=430.2 l2=9 s3=3 hist=5120:3,6144:2,...
//
// (one line in the journal). reads counts the block reads that waited, a
// join of a fetch already in flight included; l2 and s3 are the tier that
// filled the block (a read that failed, or was served from bytes L1 did not
// keep, is in neither). hist is <upper bound in microseconds>:<count> for
// every bucket in use: percentiles of the fleet come from summing it across
// lines, since percentiles themselves do not add.
//
// A read L1 serves pays one atomic load, and while the window is open one
// clock read. Prewarm and readahead never get here: only readBaseOf's guest
// reads do. A mount recovered by a new daemon is not a cold start and
// reports nothing.

// coldReadWindow is how long after its first guest read a mount is measured.
var coldReadWindow = 60 * time.Second

// coldReadSettle is how long after the window the line is written: a read
// begun inside the window counts however long it takes, up to the read's own
// deadline.
var coldReadSettle = guestReadTimeout + 5*time.Second

const (
	// coldBuckets covers waits to 2^28 us (about 268 s, past any read's
	// deadline), four buckets to each power of two.
	coldBuckets = 108
)

// coldWindow is one mount's measurement. It is its own allocation because the
// timers that close it outlive the unmount, and they must not keep a Mount and
// everything it references alive for minutes.
type coldWindow struct {
	over atomic.Bool
	win  time.Duration // coldReadWindow when the window opened

	mu        sync.Mutex
	reads     uint64
	l2, s3    uint64
	sum, peak time.Duration
	hist      [coldBuckets]uint32
}

// coldStart is called before a guest read of the base. The returned time,
// handed to coldEnd if the read missed L1, is zero once the window is over.
func (m *Mount) coldStart() time.Time {
	c := m.cold.Load()
	if c == nil {
		c = new(coldWindow)
		if m.cold.CompareAndSwap(nil, c) {
			c.open(m.key(), m.isRoot())
		} else {
			c = m.cold.Load()
		}
	}
	if c.over.Load() {
		return time.Time{}
	}
	return time.Now()
}

// open starts the window's clock.
func (c *coldWindow) open(key string, root bool) {
	c.win = coldReadWindow
	time.AfterFunc(c.win, func() {
		c.over.Store(true)
		time.AfterFunc(coldReadSettle, func() {
			log.Printf("[vold] %s cold_read root=%t %s", key, root, c.line())
		})
	})
}

// coldRecovered is the window of a mount recovered by a new daemon: already over.
var coldRecovered = func() *coldWindow {
	c := new(coldWindow)
	c.over.Store(true)
	return c
}()

// coldEnd records a read that coldStart timed and that waited for block sha.
func (m *Mount) coldEnd(t0 time.Time, sha Sha) {
	if t0.IsZero() {
		return
	}
	held, fromL2 := m.d.l1.filledBy(m.org(), sha.String())
	m.cold.Load().add(time.Since(t0), held, fromL2)
}

func (c *coldWindow) add(wait time.Duration, held, fromL2 bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reads++
	c.sum += wait
	c.peak = max(c.peak, wait)
	c.hist[coldBucket(wait.Microseconds())]++
	switch {
	case held && fromL2:
		c.l2++
	case held:
		c.s3++
	}
}

// line is the measurement as journal fields.
func (c *coldWindow) line() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var hist strings.Builder
	for b, n := range c.hist {
		if n > 0 {
			if hist.Len() > 0 {
				hist.WriteByte(',')
			}
			fmt.Fprintf(&hist, "%d:%d", coldBucketTop(b), n)
		}
	}
	ms := func(us int64) float64 { return float64(us) / 1000 }
	return fmt.Sprintf("window_s=%d reads=%d wait_ms=%d p50_ms=%.1f p95_ms=%.1f max_ms=%.1f l2=%d s3=%d hist=%s",
		int(c.win.Seconds()), c.reads, c.sum.Milliseconds(), ms(c.quantile(0.50)), ms(c.quantile(0.95)),
		ms(c.peak.Microseconds()), c.l2, c.s3, hist.String())
}

// quantile is the upper bound, in microseconds, of the bucket holding the
// q-th read. Callers hold mu.
func (c *coldWindow) quantile(q float64) int64 {
	rank := uint64(float64(c.reads)*q + 0.999999)
	var seen uint64
	for b, n := range c.hist {
		if seen += uint64(n); n > 0 && seen >= rank {
			return coldBucketTop(b)
		}
	}
	return 0
}

// coldBucket is the histogram bucket of a wait in microseconds: within 25% of
// the wait at any size.
func coldBucket(us int64) int {
	if us < 4 {
		return int(max(us, 0))
	}
	n := bits.Len64(uint64(us))
	b := (n-3)*4 + int(us>>(n-3))
	return min(b, coldBuckets-1)
}

// coldBucketTop is the exclusive upper bound of bucket b, in microseconds.
func coldBucketTop(b int) int64 {
	if b < 4 {
		return int64(b) + 1
	}
	return int64(b%4+5) << (b/4 - 1)
}
