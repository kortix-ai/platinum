package volimg

import (
	"context"
	"sync"
	"testing"
	"time"
)

// One mount's big commit must not hold another mount's one-block commit
// behind it: freed slots go round-robin across lanes with waiters.
func TestFairSemServesLanesRoundRobin(t *testing.T) {
	s := newFairSem(1)
	ctx := context.Background()
	if err := s.acquire(ctx); err != nil { // the slot is busy
		t.Fatal(err)
	}
	var mu sync.Mutex
	var order []string
	var wg sync.WaitGroup
	start := func(lane string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.acquire(WithLane(ctx, lane)); err != nil {
				t.Error(err)
				return
			}
			mu.Lock()
			order = append(order, lane)
			mu.Unlock()
			s.release()
		}()
	}
	waitQueued := func(n int) {
		for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
			s.mu.Lock()
			q := 0
			for _, l := range s.queues {
				q += len(l)
			}
			s.mu.Unlock()
			if q == n {
				return
			}
		}
		t.Fatalf("waiters never queued")
	}
	// Ten requests of the big commit queue first, then one of the small one.
	for i := 0; i < 10; i++ {
		start("big")
		waitQueued(i + 1)
	}
	start("small")
	waitQueued(11)
	s.release()
	wg.Wait()
	pos := -1
	for i, l := range order {
		if l == "small" {
			pos = i
		}
	}
	if pos < 0 || pos > 1 {
		t.Fatalf("the small lane was served at %d of %v", pos, order)
	}
}

// A waiter that gives up leaves no slot behind, granted or not, and a lowered
// limit holds new requests back until it is raised.
func TestFairSemCancelAndLimit(t *testing.T) {
	s := newFairSem(2)
	s.setLimit(1)
	if err := s.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := s.acquire(ctx); err == nil {
		t.Fatal("acquired past the limit")
	}
	s.setLimit(2)
	if err := s.acquire(context.Background()); err != nil {
		t.Fatal(err)
	}
	s.release()
	s.release()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.inflight != 0 || len(s.ring) != 0 || len(s.queues) != 0 {
		t.Fatalf("leaked: inflight=%d ring=%v queues=%v", s.inflight, s.ring, s.queues)
	}
}
