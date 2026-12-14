package hostd

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

// A guest that resumes from older than the ring catches up from metad's
// log, then continues from the ring at the element after the catch-up's
// position. If the ring trims that element before the guest's writer gets
// there (a short ring, events arriving meanwhile, a loaded host), the guest
// is not slow: it knows exactly where it is, so it catches up from metad
// again instead of getting FResync and losing the events in between.
func TestCatchupHandoffRingMovedOn(t *testing.T) {
	r := newRig(t, 1, func(c *Config) { c.RingBytes = 2 << 10 })
	w := r.guest("w", false, nil)
	s := r.rawSub(t, "s", "e1", "")
	var want []string
	add := func(i int) string {
		n := fmt.Sprintf("x%d", i)
		r := mustOK(t, w, create(n, 1))
		want = append(want, n)
		return r.Stamp
	}
	// Keep the initial subscriber caught up. The tiny ring must move past
	// its cursor during the disconnect and the stalled handoff, not before.
	for i := 0; i < 5; i++ {
		stamp := add(i)
		waitFor(t, "initial subscriber cursor", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.last >= stamp
		})
	}
	checkStream(t, "first events", s.l.names(), want)
	s.nc.Close()
	time.Sleep(20 * time.Millisecond)
	for i := 5; i < 60; i++ {
		add(i)
	}
	// the resumed guest's writer stalls right after its first catch-up
	// while more events go through the 2 KiB ring
	stalled, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	testAfterCatchup = func(cid string) {
		if cid == "s" {
			once.Do(func() { close(stalled); <-release })
		}
	}
	t.Cleanup(func() { testAfterCatchup = nil })
	s.connect(t, r.hOps, "s", "e1")
	<-stalled
	for i := 60; i < 70; i++ {
		add(i)
	}
	close(release)
	deadline := time.Now().Add(10 * time.Second)
	for len(s.l.names()) < len(want) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	checkStream(t, "catch-up handoff", s.l.names(), want)
	if s.l.resyncs != 0 {
		t.Fatalf("resyncs=%d", s.l.resyncs)
	}
}
