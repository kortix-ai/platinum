package hostd

import (
	"fmt"
	"net"
	"strings"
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
	last := ""
	for i := 60; i < 70; i++ {
		last = add(i)
	}
	// A write's answer can come before its event. Events that still come once
	// the writer goes on could push it out of so short a ring as a slow guest.
	waitFor(t, "the ring at the last event", func() bool { return r.h.vols["hv"].ring.resumeStamp() >= last })
	close(release)
	deadline := time.Now().Add(10 * time.Second)
	for len(s.l.names()) < len(want) && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	time.Sleep(50 * time.Millisecond)
	if s.l.resyncs != 0 {
		t.Fatalf("resyncs=%d: got %d of %d events", s.l.resyncs, len(s.l.names()), len(want))
	}
	checkStream(t, "catch-up handoff", s.l.names(), want)
}

// The catch-up hands the guest off at the ring's oldest element, the next
// one an append trims. A guest whose writer is held up after it sent part
// of that backlog (here its socket accepts no bytes; on a loaded host the
// writer is descheduled between two elements) while the ring moves past
// it is still not slow: its position is exact, so it catches up from
// metad again. It used to get FResync and lose the events in between
// (TestResumeAfterGuestReconnect/catchup, ~1 run in 200 under load).
func TestCatchupBacklogRingMovedOn(t *testing.T) {
	// 64 KiB of frames (the ring counts each 3x): the backlog a handoff
	// gives the guest is more than its writer's 32 KiB buffer, so the
	// writer blocks in a socket write inside it
	r := newRig(t, 1, func(c *Config) { c.RingBytes = 192 << 10 })
	w := r.guest("w", false, nil)
	s := r.rawSub(t, "s", "e1", "")
	rg := r.h.vols["hv"].ring
	ringAt := func() (base, end uint64, start string) {
		rg.mu.Lock()
		defer rg.mu.Unlock()
		return rg.base, rg.base + uint64(len(rg.els)), rg.start
	}
	pad := "-" + strings.Repeat("p", 160) // bigger events: fewer writes fill the ring
	var want []string
	add := func() string {
		n := fmt.Sprintf("x%d%s", len(want), pad)
		stamp := mustOK(t, w, create(n, 1)).Stamp
		want = append(want, n)
		if len(want) > 5000 {
			t.Fatalf("the ring never moved on")
		}
		return stamp
	}
	for i := 0; i < 5; i++ {
		stamp := add()
		waitFor(t, "initial subscriber cursor", func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			return s.last >= stamp
		})
	}
	s.nc.Close()
	s.mu.Lock()
	from := s.last
	s.mu.Unlock()
	// written while it is away, until the ring has moved past its position
	for _, _, start := ringAt(); start <= from; _, _, start = ringAt() {
		add()
	}
	// the resumed guest's socket stops accepting bytes right after its
	// catch-up: its writer blocks inside the backlog it was handed
	caught, proceed := make(chan struct{}), make(chan struct{})
	var once sync.Once
	testAfterCatchup = func(cid string) {
		if cid == "s" {
			once.Do(func() { close(caught); <-proceed })
		}
	}
	t.Cleanup(func() { testAfterCatchup = nil })
	r.sl.drain()
	s.connect(t, r.hOps, "s", "e1")
	sc := r.sl.next(t)
	select {
	case <-caught:
	case <-time.After(10 * time.Second):
		t.Fatal("the resumed guest never caught up from metad")
	}
	sc.stall()
	close(proceed)
	sc.waitBlocked(t)
	var g *gconn
	r.h.gconns.Range(func(k, _ any) bool {
		if c := k.(*gconn); c.nc == net.Conn(sc) {
			g = c
		}
		return g == nil
	})
	// read after waitBlocked: the writer set them before its blocked Write
	seq, after := g.seq, g.after
	if base, end, _ := ringAt(); seq <= base || seq >= end || after != "" {
		t.Fatalf("writer blocked at element %d after %q, ring %d..%d: want past the first element of the backlog, before its end", seq, after, base, end)
	}
	// the ring moves past the blocked writer
	for base, _, _ := ringAt(); base <= seq; base, _, _ = ringAt() {
		add()
	}
	sc.release()
	waitFor(t, "every event, or a resync", func() bool {
		s.l.mu.Lock()
		defer s.l.mu.Unlock()
		return len(s.l.stamps) >= len(want) || s.l.resyncs > 0
	})
	time.Sleep(50 * time.Millisecond)
	short := func(ns []string) []string {
		out := make([]string, len(ns))
		for i, n := range ns {
			out[i] = strings.TrimSuffix(n, pad)
		}
		return out
	}
	s.l.mu.Lock()
	resyncs := s.l.resyncs
	s.l.mu.Unlock()
	if resyncs != 0 {
		t.Fatalf("resyncs=%d: got %d of %d events", resyncs, len(s.l.names()), len(want))
	}
	checkStream(t, "catch-up backlog", short(s.l.names()), short(want))
	if n := r.h.st.catchups.Load(); n < 2 {
		t.Fatalf("catchups=%d, want a second catch-up from metad", n)
	}
}
