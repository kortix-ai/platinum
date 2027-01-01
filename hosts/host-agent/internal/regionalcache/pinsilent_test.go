package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// freezer is a cache node that can take a write and never answer it.
type freezer struct {
	frozen atomic.Bool
	puts   atomic.Int32
	n      atomic.Int32
	c      *Client
	ep     *endpointState
}

func newFreezer(t *testing.T) *freezer {
	f, done := &freezer{}, make(chan struct{})
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.puts.Add(1)
		if f.frozen.Load() {
			<-done
			return
		}
		w.Header().Set(PinCapsHeader, PinCaps)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(func() { close(done); ts.Close() })
	f.c = newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	f.ep = f.c.endpoints[0]
	return f
}

// flush is one object of a flush: the caller's own deadline ends the write.
func (f *freezer) flush() error {
	ctx, cancel := context.WithTimeout(context.Background(), pinSilentAfter+200*time.Millisecond)
	defer cancel()
	b := []byte(fmt.Sprint("block ", f.n.Add(1)))
	_, err := f.c.PutPinned(ctx, storeTestSHA(b), b, time.Now().Add(time.Hour))
	return err
}

// A node that takes writes and answers none costs a flush its budget twice,
// not on every object: pinned writes then fail at once and go to S3. When
// the window ends one write asks the node; its answer ends the stand-down.
func TestPinnedWritesSkipANodeThatNeverAnswers(t *testing.T) {
	f := newFreezer(t)
	f.frozen.Store(true)
	for range 2 {
		if err := f.flush(); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("a write to a frozen node: %v", err)
		}
	}
	start := time.Now()
	for range 20 {
		if err := f.flush(); !errors.Is(err, errFillSuppressed) {
			t.Fatalf("a write to a node that went silent twice: %v, want it skipped", err)
		}
	}
	if el, n := time.Since(start), f.puts.Load(); el > 500*time.Millisecond || n != 2 {
		t.Fatalf("20 writes took %v and the node was asked %d times, want at once and 2", el, n)
	}
	if !f.ep.availableForFill(time.Now()) {
		t.Fatal("the stand-down is for pinned writes; it stopped the fills too")
	}

	expire := func() { f.ep.mu.Lock(); f.ep.pinDownUntil = time.Now().Add(-time.Millisecond); f.ep.mu.Unlock() }
	// Still frozen after the window: one write of many pays for asking.
	expire()
	var wg sync.WaitGroup
	var asked atomic.Int32
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if errors.Is(f.flush(), context.DeadlineExceeded) {
				asked.Add(1)
			}
		}()
	}
	wg.Wait()
	if n := asked.Load(); n != 1 {
		t.Fatalf("%d of 8 writes waited for the node after the window, want one", n)
	}
	if err := f.flush(); !errors.Is(err, errFillSuppressed) {
		t.Fatalf("after the node stayed silent again: %v, want it skipped", err)
	}

	f.frozen.Store(false)
	expire()
	for range 5 {
		if err := f.flush(); err != nil {
			t.Fatalf("the node answers again: %v", err)
		}
	}
}

// A hiccup of a healthy node, however many writes it catches at once, does
// not take the node from every volume on the host. Nor do two hiccups with an
// answered write between them, nor a caller with little time left.
func TestOneSilenceDoesNotStandANodeDown(t *testing.T) {
	f := newFreezer(t)
	ok := func(when string) {
		t.Helper()
		f.frozen.Store(false)
		if err := f.flush(); err != nil {
			t.Fatalf("%s: %v", when, err)
		}
	}
	ok("before")
	for i := range 2 {
		f.frozen.Store(true)
		var wg sync.WaitGroup
		for range pinGateStart {
			wg.Add(1)
			go func() { defer wg.Done(); _ = f.flush() }()
		}
		wg.Wait()
		ok(fmt.Sprint("after hiccup ", i+1))
	}
	f.frozen.Store(true)
	for range 5 {
		ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
		b := []byte("hurried")
		if _, err := f.c.PutPinned(ctx, storeTestSHA(b), b, time.Now().Add(time.Hour)); err == nil {
			t.Fatal("stored on a frozen node")
		}
		cancel()
	}
	ok("after callers with little time")
}
