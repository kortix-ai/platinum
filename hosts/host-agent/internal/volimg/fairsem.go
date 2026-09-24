package volimg

import (
	"context"
	"strings"
	"sync"
)

// Lanes share the store's request slots fairly. A lane is whatever the caller
// names in its context (vold uses one per mount): when slots are short, the
// next free one goes to the next lane with a waiter, round-robin, so one
// mount's ten-thousand-block commit cannot hold every other mount's one-block
// commit (or a guest's cold read) behind it.

type laneKey struct{}

// WithLane tags ctx so the store requests made under it queue in lane.
func WithLane(ctx context.Context, lane string) context.Context {
	return context.WithValue(ctx, laneKey{}, lane)
}

// DemandLanePrefix names the lanes of guest demand reads (vold uses
// "r/<mount>"): a guest is blocked on each of them. They keep a reserve of
// slots nothing else can take, above the store's current limit, so neither
// a lowered share (a snapshot upload running) nor hedges and commits can
// starve a guest's cold read.
const DemandLanePrefix = "r/"

func laneOf(ctx context.Context) string {
	s, _ := ctx.Value(laneKey{}).(string)
	return s
}

func isDemand(lane string) bool { return strings.HasPrefix(lane, DemandLanePrefix) }

// fairSem is a counting semaphore whose waiters are served round-robin across
// lanes, FIFO within a lane. Its limit can drop below its size at run time
// (another process needs the host's request budget), and rises back.
type fairSem struct {
	mu       sync.Mutex
	size     int
	limit    int
	reserve  int // extra slots above limit for demand lanes only
	inflight int
	queues   map[string][]chan struct{}
	ring     []string // lanes with waiters, in service order
	next     int
}

func newFairSem(size int) *fairSem {
	if size <= 0 {
		size = 1
	}
	return &fairSem{size: size, limit: size, reserve: max(2, size/8), queues: map[string][]chan struct{}{}}
}

// capOf is how many slots may be in use when a request of lane takes one.
func (s *fairSem) capOf(lane string) int {
	if isDemand(lane) {
		return s.limit + s.reserve
	}
	return s.limit
}

// tryAcquireSpare takes a slot for optional work (a hedge) only when the
// store has room to spare: its full share, nobody waiting, and a quarter of
// the slots free. It never queues, so optional work cannot delay a request
// that has to happen.
func (s *fairSem) tryAcquireSpare() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.limit < s.size || len(s.ring) > 0 || s.inflight >= s.limit-max(1, s.limit/4) {
		return false
	}
	s.inflight++
	return true
}

// setLimit caps the slots in use at n (clamped to [1, size]).
func (s *fairSem) setLimit(n int) {
	s.mu.Lock()
	s.limit = min(max(n, 1), s.size)
	s.dispatchLocked()
	s.mu.Unlock()
}

func (s *fairSem) acquire(ctx context.Context) error {
	lane := laneOf(ctx)
	s.mu.Lock()
	// Straight in when under this lane's cap and no waiter could take the
	// slot instead: none waits, or all that wait are held at the limit
	// (only demand lanes pass it).
	if s.inflight < s.capOf(lane) && (len(s.ring) == 0 || s.inflight >= s.limit) {
		s.inflight++
		s.mu.Unlock()
		return nil
	}
	ch := make(chan struct{})
	if len(s.queues[lane]) == 0 {
		s.ring = append(s.ring, lane)
	}
	s.queues[lane] = append(s.queues[lane], ch)
	s.mu.Unlock()
	select {
	case <-ch:
		return nil
	case <-ctx.Done():
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	q := s.queues[lane]
	for i, c := range q {
		if c == ch {
			s.queues[lane] = append(q[:i:i], q[i+1:]...)
			if len(s.queues[lane]) == 0 {
				s.dropLaneLocked(lane)
			}
			return ctx.Err()
		}
	}
	// Granted while giving up: hand the slot on.
	s.inflight--
	s.dispatchLocked()
	return ctx.Err()
}

func (s *fairSem) release() {
	s.mu.Lock()
	s.inflight--
	s.dispatchLocked()
	s.mu.Unlock()
}

func (s *fairSem) dropLaneLocked(lane string) {
	delete(s.queues, lane)
	for i, l := range s.ring {
		if l == lane {
			s.ring = append(s.ring[:i], s.ring[i+1:]...)
			if s.next > i {
				s.next--
			}
			break
		}
	}
	if s.next >= len(s.ring) {
		s.next = 0
	}
}

func (s *fairSem) dispatchLocked() {
	for len(s.ring) > 0 {
		if s.next >= len(s.ring) {
			s.next = 0
		}
		// The next lane in turn that may take a slot now: any lane under
		// the limit, only demand lanes in the reserve above it.
		pick := -1
		for k := range s.ring {
			i := (s.next + k) % len(s.ring)
			if s.inflight < s.capOf(s.ring[i]) {
				pick = i
				break
			}
		}
		if pick < 0 {
			return
		}
		s.next = pick
		lane := s.ring[s.next]
		q := s.queues[lane]
		ch := q[0]
		s.queues[lane] = q[1:]
		s.inflight++
		close(ch)
		if len(s.queues[lane]) == 0 {
			s.dropLaneLocked(lane)
		} else {
			s.next++
		}
	}
}
