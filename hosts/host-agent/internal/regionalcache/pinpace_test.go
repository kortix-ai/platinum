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

// A node that refuses pinned writes for now (503, Retry-After) is waited
// out: the write is asked again and stored, instead of failing the block
// over to S3 before the ack.
func TestPutPinnedWaitsOutABusyNode(t *testing.T) {
	var puts atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(PinCapsHeader, PinCaps)
		if puts.Add(1) <= 1 {
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	body := []byte("block")
	start := time.Now()
	if _, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("pinned write against a busy node: %v", err)
	}
	if n := puts.Load(); n != 2 {
		t.Fatalf("%d puts, want stored on the second", n)
	}
	if el := time.Since(start); el < 600*time.Millisecond {
		t.Fatalf("asked again after %v: Retry-After not honoured", el)
	}
	if c.Snapshot().PinWaits == 0 {
		t.Fatal("waits not counted")
	}
}

// A best-effort fill's refusal opens the short busy window. A pinned write
// waits it out instead of being suppressed with the fills; a node standing
// down for being unreachable still fails it at once.
func TestPutPinnedIsNotSuppressedByABusyFillWindow(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(PinCapsHeader, PinCaps)
		w.WriteHeader(http.StatusCreated)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	body := []byte("block")
	sha := storeTestSHA(body)
	ep := c.order(sha)[0]
	ep.fillFailure(time.Now(), fillFailureAdmission, c.openAfter, c.window)
	if ep.availableForFill(time.Now()) {
		t.Fatal("no window opened")
	}
	if _, err := c.PutPinned(context.Background(), sha, body, time.Now().Add(time.Hour)); err != nil {
		t.Fatalf("pinned write in a busy window: %v", err)
	}
	for range c.openAfter {
		ep.fillFailure(time.Now(), fillFailureTransport, c.openAfter, c.window)
	}
	start := time.Now()
	_, err := c.PutPinned(context.Background(), sha, body, time.Now().Add(time.Hour))
	if !errors.Is(err, errFillSuppressed) {
		t.Fatalf("pinned write to a node standing down: %v, want suppressed", err)
	}
	if el := time.Since(start); el > 100*time.Millisecond {
		t.Fatalf("a node standing down took %v to refuse", el)
	}
}

// A burst of pinned writes is paced through the node's gate: never more in
// flight than its width, which opens past the fills' bound of 8 while the
// node keeps up and halves when it refuses.
func TestPutPinnedBurstIsPacedThroughTheGate(t *testing.T) {
	var inflight, peak atomic.Int32
	var refuse atomic.Bool
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(PinCapsHeader, PinCaps)
		n := inflight.Add(1)
		defer inflight.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		if refuse.Load() {
			w.Header().Set("Retry-After", "1")
			http.Error(w, "busy", http.StatusServiceUnavailable)
			return
		}
		time.Sleep(10 * time.Millisecond)
		w.WriteHeader(http.StatusCreated)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	ep := c.endpoints[0]
	var wg sync.WaitGroup
	work := make(chan int)
	var failed atomic.Int32
	for range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range work {
				body := []byte(fmt.Sprintf("block %d", i))
				if _, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour)); err != nil {
					failed.Add(1)
				}
			}
		}()
	}
	for i := range 2000 {
		work <- i
	}
	close(work)
	wg.Wait()
	if failed.Load() != 0 {
		t.Fatalf("%d pinned writes failed", failed.Load())
	}
	if p, w := peak.Load(), ep.pins.width(); p > int32(pinGateMax) || w <= defaultProducerWritesPerEndpoint {
		t.Fatalf("peak %d in flight, width %d: want at most %d and wider than %d", p, w, pinGateMax, defaultProducerWritesPerEndpoint)
	}
	wide := ep.pins.width()
	refuse.Store(true)
	body := []byte("refused")
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := c.PutPinned(ctx, storeTestSHA(body), body, time.Now().Add(time.Hour)); err == nil {
		t.Fatal("stored against a refusing node")
	}
	if w := ep.pins.width(); w != max(wide/2, pinGateMin) {
		t.Fatalf("width %d after a refusal, want %d", w, max(wide/2, pinGateMin))
	}
}

// A 503 without Retry-After is a node not serving (disabled, guarded,
// starting or stopping), not a busy one: the pinned write fails at once and
// the node stands down, so the next ones go to S3 without asking it.
func TestPutPinnedFailsAtOnceOnANodeNotServing(t *testing.T) {
	var puts atomic.Int32
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		puts.Add(1)
		http.Error(w, "cache node disabled", http.StatusServiceUnavailable)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	body := []byte("block")
	start := time.Now()
	if _, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour)); err == nil {
		t.Fatal("stored on a node not serving")
	}
	if el := time.Since(start); el > 500*time.Millisecond || puts.Load() != 1 {
		t.Fatalf("%d puts in %v: want one, failed at once", puts.Load(), el)
	}
	_, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour))
	if !errors.Is(err, errFillSuppressed) || puts.Load() != 1 {
		t.Fatalf("next pinned write: %v after %d puts, want suppressed without asking", err, puts.Load())
	}
}

// Background pins (staging) take at most half of a node's gate: a commit's
// wave always finds the rest.
func TestPinGateKeepsHalfForCommits(t *testing.T) {
	g := newPinGate(pinGateMax)
	bg := PinInBackground(context.Background())
	for range pinGateStart / 2 {
		if err := g.acquire(bg, time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithTimeout(bg, 50*time.Millisecond)
	defer cancel()
	if err := g.acquire(ctx, time.Time{}); err == nil {
		t.Fatal("background pins took more than half the gate")
	}
	for range pinGateStart / 2 {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		err := g.acquire(ctx, time.Time{})
		cancel()
		if err != nil {
			t.Fatalf("a commit's pin found no slot: %v", err)
		}
	}
}

// A write bound the client was given caps its pinned writes too.
func TestPinnedWritesFollowTheConfiguredWriteBound(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(PinCapsHeader, PinCaps)
		w.WriteHeader(http.StatusCreated)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass, MaxConcurrentProducerWritesPerEndpoint: 4})
	for i := range 64 {
		body := []byte(fmt.Sprintf("block %d", i))
		if _, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	if w := c.endpoints[0].pins.width(); w != 4 {
		t.Fatalf("width %d, want the configured 4", w)
	}
}

// A read probing the node is waited for, not raced and not taken for down.
func TestPinWaitWaitsForAReadProbe(t *testing.T) {
	e := &endpointState{}
	e.probing = true
	if wait, down := e.pinWait(time.Now()); down || wait <= 0 {
		t.Fatalf("wait %v down %v during a probe", wait, down)
	}
}

// A node that refuses every pinned write (503, Retry-After) costs each
// write at most its queue budget, never the caller's whole ctx: the block
// goes to S3 before the ack instead, which takes less time than waiting.
func TestPutPinnedGivesUpOnABusyNodeWithinItsQueueBudget(t *testing.T) {
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set(PinCapsHeader, PinCaps)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	var wg sync.WaitGroup
	var slowest atomic.Int64
	var stored atomic.Int32
	start := time.Now()
	for i := range 64 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			body := []byte(fmt.Sprintf("block %d", i))
			t0 := time.Now()
			_, err := c.PutPinned(context.Background(), storeTestSHA(body), body, time.Now().Add(time.Hour))
			if err == nil {
				stored.Add(1)
			}
			for el, s := int64(time.Since(t0)), slowest.Load(); el > s && !slowest.CompareAndSwap(s, el); s = slowest.Load() {
			}
		}()
	}
	wg.Wait()
	if stored.Load() != 0 {
		t.Fatalf("%d writes stored on a node refusing every one", stored.Load())
	}
	if s, all := time.Duration(slowest.Load()), time.Since(start); s > pinQueueBudget+time.Second || all > pinQueueBudget+time.Second {
		t.Fatalf("slowest write gave up after %v (all after %v): want within the %v queue budget", s, all, pinQueueBudget)
	}
}

// A write queued for a slot gives up at once when the node says it is busy
// until past the write's budget, rather than at the end of the budget.
func TestPinGateShedsAQueuedWriteWhenTheNodeIsBusyPastItsBudget(t *testing.T) {
	g := newPinGate(4)
	for range 4 {
		if err := g.acquire(context.Background(), time.Time{}); err != nil {
			t.Fatal(err)
		}
	}
	done := make(chan error, 1)
	start := time.Now()
	go func() { done <- g.acquire(context.Background(), time.Now().Add(pinQueueBudget)) }()
	time.Sleep(20 * time.Millisecond)
	g.release(false, time.Now(), pinBusy, 5*time.Second)
	select {
	case err := <-done:
		if !errors.Is(err, errPinQueue) {
			t.Fatalf("queued write: %v, want errPinQueue", err)
		}
		if el := time.Since(start); el > pinQueueBudget/2 {
			t.Fatalf("shed after %v", el)
		}
	case <-time.After(pinQueueBudget + time.Second):
		t.Fatal("queued write never gave up")
	}
}
