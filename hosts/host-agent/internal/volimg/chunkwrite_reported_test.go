package volimg

import (
	"context"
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
	commit := func(cat ChunkCatalog, reported func(func())) {
		s := newSynth(8, 41)
		dirty := map[int64]bool{}
		f := s.newFile(textData(42, 300<<10), dirty)
		c := &synthCommit{t: t, st: NewMemStore(), cat: cat, org: "org", shas: map[int64]SHA{}, reported: reported}
		c.commit(s, dirty, []*synthFile{f})
	}

	held := &heldStored{memCatalog: newMemCatalog(), open: make(chan struct{})}
	var wait func()
	commit(held, func(w func()) { wait = w })
	if wait == nil {
		t.Fatal("the write returned without handing over the wait for its reports")
	}
	if held.started.Load() == 0 || held.done.Load() != 0 {
		t.Fatalf("reports started %d, done %d: want one in flight as the write returns", held.started.Load(), held.done.Load())
	}
	waited := make(chan struct{})
	go func() { wait(); close(waited) }()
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
