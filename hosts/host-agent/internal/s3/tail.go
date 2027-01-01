package s3

import (
	"slices"
	"sync"
	"time"
)

// PutTail decides when a PUT still running is a straggler worth a second
// request. Measured against Scaleway fr-par (2026-11-01): 1 MiB PUTs in a
// 64-wide upload take p50 ~110 ms and p99 ~700 ms, and the slowest of the
// rest stays within ~1.2x p99, but about one PUT in 500 gets no response
// for 26-30 s. A save of 1000+ chunks therefore almost always holds one, and
// the save waits on it. The two modes are far apart, so a twin sent at a
// small multiple of the recent p99 catches nearly every straggler and almost
// nothing else.
//
// A twin of a content-addressed PUT writes the same bytes to the same key,
// so the only cost is the extra request. That is bounded by a budget: each
// PUT started earns hedgeBudget of a twin, up to tailBurst saved (stalls come in bursts), so twins
// stay at about 2% of PUTs even when the whole bucket slows down and every
// request looks like a straggler. The budget also refills at tailRefill per
// second: a straggler at the end of a save, when no PUT is left to start,
// would otherwise wait out the burst that spent it.
type PutTail struct {
	mu      sync.Mutex
	classes [tailClasses]tailClass
	tokens  float64
	refill  time.Time // when tokens last earned tailRefill
	now     func() time.Time
}

type tailClass struct {
	ring  [tailWindow]time.Duration
	n     int // samples recorded, saturating at tailWindow for the ring
	next  int
	since int           // samples since p99 was computed
	p99   time.Duration // 0 until tailMinSamples are in
}

const (
	tailClasses    = 5
	tailWindow     = 512
	tailMinSamples = 64
	tailRecompute  = 32
	// tailMult x the recent p99 is when a PUT counts as a straggler.
	tailMult = 2
	// hedgeBudget is the twins each started PUT earns; tailBurst caps the
	// savings, and a fresh tracker starts with tailBurst so the first
	// straggler on a quiet host is hedged too.
	hedgeBudget = 0.02
	tailBurst   = 8
	tailRefill  = 1.0 // twins per second
)

// NewPutTail returns a tracker with a full burst and no samples.
func NewPutTail() *PutTail { return &PutTail{tokens: tailBurst, now: time.Now} }

// DefaultPutTail is shared by every uploader in the process: they all PUT to
// the same endpoint over the same link, so they learn one latency profile and
// spend one budget.
var DefaultPutTail = NewPutTail()

// classOf buckets bodies by size: latency grows with the body.
func classOf(size int) int {
	switch {
	case size <= 256<<10:
		return 0
	case size <= 1280<<10:
		return 1
	case size <= 4<<20:
		return 2
	case size <= 16<<20:
		return 3
	}
	return 4
}

// tailFloor is the earliest a PUT of size bytes is hedged: 250 ms plus the
// body at 8 MiB/s. tailCeil is the latest, and the delay used until enough
// samples are in: 2 s plus the body at 4 MiB/s.
func tailFloor(size int) time.Duration {
	return 250*time.Millisecond + time.Duration(size)*time.Second/(8<<20)
}

func tailCeil(size int) time.Duration {
	return 2*time.Second + time.Duration(size)*time.Second/(4<<20)
}

// Observe records one PUT request of size bytes that succeeded after d,
// counted from when it was sent.
func (t *PutTail) Observe(size int, d time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	c := &t.classes[classOf(size)]
	c.ring[c.next] = d
	c.next = (c.next + 1) % tailWindow
	c.n = min(c.n+1, tailWindow)
	c.since++
	if c.n >= tailMinSamples && (c.p99 == 0 || c.since >= tailRecompute) {
		s := slices.Clone(c.ring[:c.n])
		slices.Sort(s)
		c.p99 = s[(len(s)-1)*99/100]
		c.since = 0
	}
}

// HedgeAfter is how long a PUT of size bytes may run before it is a
// straggler: tailMult x the recent p99 for its size, within
// [tailFloor, tailCeil], and tailCeil until the size has tailMinSamples.
func (t *PutTail) HedgeAfter(size int) time.Duration {
	t.mu.Lock()
	p99 := t.classes[classOf(size)].p99
	t.mu.Unlock()
	if p99 == 0 {
		return tailCeil(size)
	}
	return min(max(tailMult*p99, tailFloor(size)), tailCeil(size))
}

// Started earns the budget for one PUT request sent.
func (t *PutTail) Started() {
	t.mu.Lock()
	t.earnLocked(hedgeBudget)
	t.mu.Unlock()
}

// earnLocked adds n plus the time refill since the last call, up to the burst.
func (t *PutTail) earnLocked(n float64) {
	now := t.now()
	if !t.refill.IsZero() {
		n += now.Sub(t.refill).Seconds() * tailRefill
	}
	t.refill = now
	t.tokens = min(t.tokens+n, tailBurst)
}

// Spend takes one twin from the budget, or reports that none is left.
func (t *PutTail) Spend() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.earnLocked(0)
	if t.tokens < 1 {
		return false
	}
	t.tokens--
	return true
}
