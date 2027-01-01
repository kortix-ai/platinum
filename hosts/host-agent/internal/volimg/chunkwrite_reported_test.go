package volimg

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// heldStored is a catalog whose Stored reports wait for open to close.
type heldStored struct {
	*memCatalog
	open    chan struct{}
	started atomic.Int64
	done    atomic.Int64
}

func (c *heldStored) Stored(ctx context.Context, org, vol, upload string, refs []ChunkRef) error {
	c.started.Add(1)
	select {
	case <-c.open:
	case <-ctx.Done():
		return ctx.Err()
	}
	defer c.done.Add(1)
	return c.memCatalog.Stored(ctx, org, vol, upload, refs)
}

// A write whose caller takes over the wait for its catalog reports returns
// once its recipes are stored, with a report still in flight, and the
// report still lands: the caller's wait returns only after it. A write
// that keeps the wait returns only after its reports.
func TestChunkedReportsWaitHandedToCaller(t *testing.T) {
	commit := func(cat ChunkCatalog, reported func(func() int)) {
		s := newSynth(8, 41)
		dirty := map[int64]bool{}
		f := s.newFile(textData(42, 300<<10), dirty)
		c := &synthCommit{t: t, st: NewMemStore(), cat: cat, org: "org", shas: map[int64]SHA{}, reported: reported}
		c.commit(s, dirty, []*synthFile{f})
	}

	held := &heldStored{memCatalog: newMemCatalog(), open: make(chan struct{})}
	var wait func() int
	commit(held, func(w func() int) { wait = w })
	if wait == nil {
		t.Fatal("the write returned without handing over the wait for its reports")
	}
	if held.started.Load() == 0 || held.done.Load() != 0 {
		t.Fatalf("reports started %d, done %d: want one in flight as the write returns", held.started.Load(), held.done.Load())
	}
	waited := make(chan struct{})
	go func() { _ = wait(); close(waited) }()
	select {
	case <-waited:
		t.Fatal("the wait returned before the report it waits for")
	case <-time.After(50 * time.Millisecond):
	}
	close(held.open)
	<-waited
	if held.done.Load() != held.started.Load() {
		t.Fatalf("reports done %d of %d after the wait", held.done.Load(), held.started.Load())
	}
	stored := 0
	for _, r := range held.rows {
		if r.state == CatalogStored {
			stored++
		}
	}
	if stored == 0 {
		t.Fatal("the reports the caller waited for recorded nothing")
	}

	kept := &heldStored{memCatalog: newMemCatalog(), open: make(chan struct{})}
	time.AfterFunc(100*time.Millisecond, func() { close(kept.open) })
	t0 := time.Now()
	commit(kept, nil)
	if d := time.Since(t0); d < 100*time.Millisecond || kept.done.Load() != kept.started.Load() || kept.started.Load() == 0 {
		t.Fatalf("a write that keeps the wait returned after %s with %d of %d reports done", d, kept.done.Load(), kept.started.Load())
	}
}

// A commit called off (an unmount, a delete, a shutdown) with a report stuck
// in the catalog does not wait out the catalog budget: its wait gives the
// report reportGrace and abandons it, cancelling its call.
func TestChunkedReportsWaitCutShortWhenCommitCancelled(t *testing.T) {
	defer func(g time.Duration) { reportGrace = g }(reportGrace)
	reportGrace = 100 * time.Millisecond
	held := &heldStored{memCatalog: newMemCatalog(), open: make(chan struct{})} // never opened
	ctx, cancel := context.WithCancel(context.Background())
	s := newSynth(8, 43)
	dirty := map[int64]bool{}
	f := s.newFile(textData(44, 300<<10), dirty)
	var wait func() int
	c := &synthCommit{t: t, st: NewMemStore(), cat: held, org: "org", shas: map[int64]SHA{}, ctx: ctx,
		reported: func(w func() int) { wait = w }}
	c.commit(s, dirty, []*synthFile{f})
	if wait == nil || held.started.Load() == 0 {
		t.Fatalf("want a report in flight as the write returns (wait set %v, started %d)", wait != nil, held.started.Load())
	}
	cancel()
	t0 := time.Now()
	_ = wait()
	if d := time.Since(t0); d > reportGrace+time.Second {
		t.Fatalf("a cancelled commit waited %s for a stuck report (grace %s)", d, reportGrace)
	}
	if held.done.Load() != 0 {
		t.Fatal("the stuck report recorded something")
	}
}

// testLogf is a t.Logf that is safe to hand to code whose goroutines may log
// after the test returns (reporters outliving a cancelled commit by
// reportGrace): lines arriving after the test ends are dropped.
func testLogf(t *testing.T) func(string, ...any) {
	var mu sync.Mutex
	done := false
	t.Cleanup(func() { mu.Lock(); done = true; mu.Unlock() })
	return func(format string, args ...any) {
		mu.Lock()
		defer mu.Unlock()
		if !done {
			t.Logf(format, args...)
		}
	}
}
