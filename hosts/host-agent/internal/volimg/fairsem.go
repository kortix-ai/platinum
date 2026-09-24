package volimg

import (
	"context"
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

func laneOf(ctx context.Context) string {
	s, _ := ctx.Value(laneKey{}).(string)
	return s
}

// fairSem is a counting semaphore whose waiters are served round-robin across
// lanes, FIFO within a lane. Its limit can drop below its size at run time
// (another process needs the host's request budget), and rises back.
type fairSem struct {
	mu       sync.Mutex
	size     int
	limit    int
	inflight int
	queues   map[string][]chan struct{}
	ring     []string // lanes with waiters, in service order
	next     int
}

func newFairSem(size int) *fairSem {
	if size <= 0 {
		size = 1
	}
	return &fairSem{size: size, limit: size, queues: map[string][]chan struct{}{}}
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
	if s.inflight < s.limit && len(s.ring) == 0 {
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
	for s.inflight < s.limit && len(s.ring) > 0 {
		if s.next >= len(s.ring) {
			s.next = 0
		}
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
