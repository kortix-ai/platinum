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

// Store classes, highest priority first. A lane's class comes from its prefix:
// "r/" is demand (a guest is blocked on it), "pw/" and "pf/" (prewarm and
// block prefetch) are background, and every other lane (commits, uploads,
// write-behind, an untagged request) is commit. Demand keeps a reserve above
// the limit, commit keeps a floor of slots background cannot take, and
// background is capped at an eighth of the store, so a flood of prefetch
// cannot starve a cold read or a save.
const (
	classDemand = iota
	classCommit
	classBackground
	classHedge // an optional twin request: counted in inflight only
	numClasses
)

// bgEvery: with commit work always waiting, every bgEvery-th grant still goes
// to a waiting background lane, so background is slowed, never starved.
const bgEvery = 8

func classOf(lane string) int {
	switch {
	case isDemand(lane):
		return classDemand
	case strings.HasPrefix(lane, "pw/"), strings.HasPrefix(lane, "pf/"):
		return classBackground
	}
	return classCommit
}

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
	classIn  [numClasses]int
	fgLanes  int // lanes in ring that are not background
	grants   int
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

// bgCap is how many slots background requests may hold at once.
func (s *fairSem) bgCap() int { return max(1, s.limit/8) }

// commitFloor is the slots kept for commit requests that background cannot
// take: a quarter of the limit, none on a store too small to split.
func (s *fairSem) commitFloor() int {
	if s.limit < 8 {
		return 0
	}
	return s.limit / 4
}

// foregroundLocked says whether demand or commit work is in flight or
// waiting. Only then are background held to its cap and the commit floor
// kept free; on an idle store background (prewarm, prefetch) may use every
// slot, since there is nothing to protect.
func (s *fairSem) foregroundLocked() bool {
	return s.fgLanes > 0 || s.classIn[classDemand]+s.classIn[classCommit] > 0
}

// eligible says whether a request of lane may take a slot now.
func (s *fairSem) eligible(lane string) bool {
	if s.inflight >= s.capOf(lane) {
		return false
	}
	if classOf(lane) == classBackground && s.foregroundLocked() {
		if s.classIn[classBackground] >= s.bgCap() {
			return false
		}
		unmet := max(0, s.commitFloor()-s.classIn[classCommit])
		if s.inflight+unmet >= s.limit {
			return false
		}
	}
	return true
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
	s.classIn[classHedge]++
	return true
}

// releaseHedge gives back a slot taken by tryAcquireSpare.
func (s *fairSem) releaseHedge() {
	s.mu.Lock()
	s.inflight--
	s.classIn[classHedge]--
	s.dispatchLocked()
	s.mu.Unlock()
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
	if len(s.ring) == 0 && s.eligible(lane) {
		s.inflight++
		s.classIn[classOf(lane)]++
		s.mu.Unlock()
		return nil
	}
	ch := make(chan struct{})
	if len(s.queues[lane]) == 0 {
		s.ring = append(s.ring, lane)
		if classOf(lane) != classBackground {
			s.fgLanes++
		}
	}
	s.queues[lane] = append(s.queues[lane], ch)
	// A waiter may be takeable at once: a request held back by its class
	// does not hold up a higher one that arrives behind it.
	s.dispatchLocked()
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
	s.classIn[classOf(lane)]--
	s.dispatchLocked()
	return ctx.Err()
}

// release gives back a slot taken by acquire under ctx.
func (s *fairSem) release(ctx context.Context) {
	s.mu.Lock()
	s.inflight--
	s.classIn[classOf(laneOf(ctx))]--
	s.dispatchLocked()
	s.mu.Unlock()
}

func (s *fairSem) dropLaneLocked(lane string) {
	delete(s.queues, lane)
	for i, l := range s.ring {
		if l == lane {
			if classOf(lane) != classBackground {
				s.fgLanes--
			}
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
		// Class order: demand, commit, background; background goes first on
		// every bgEvery-th grant. Within a class, lanes take turns.
		order := [3]int{classDemand, classCommit, classBackground}
		if s.grants%bgEvery == bgEvery-1 {
			order = [3]int{classBackground, classDemand, classCommit}
		}
		pick := -1
	find:
		for _, cl := range order {
			for k := range s.ring {
				i := (s.next + k) % len(s.ring)
				if classOf(s.ring[i]) == cl && s.eligible(s.ring[i]) {
					pick = i
					break find
				}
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
		s.classIn[classOf(lane)]++
		s.grants++
		close(ch)
		if len(s.queues[lane]) == 0 {
			s.dropLaneLocked(lane)
		} else {
			s.next++
		}
	}
}
