package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// A healthy node must retain fresh chunks even when the upload fanout exceeds
// the write bound. The bound controls concurrency, not which chunks get cached.
func TestFillAdmissionBurstPreservesChunks(t *testing.T) {
	const limit, count = 2, 8
	var active, peak atomic.Int64
	var stored sync.Map
	entered := make(chan struct{}, count)
	release := make(chan struct{})
	unblock := sync.OnceFunc(func() { close(release) })
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			if blob, ok := stored.Load(r.URL.Path); ok {
				_, _ = w.Write(blob.([]byte))
			} else {
				http.NotFound(w, r)
			}
			return
		}
		n := active.Add(1)
		defer active.Add(-1)
		for p := peak.Load(); n > p && !peak.CompareAndSwap(p, n); p = peak.Load() {
		}
		entered <- struct{}{}
		<-release
		blob, _ := io.ReadAll(r.Body)
		stored.Store(r.URL.Path, blob)
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(unblock)
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "test",
		MaxConcurrentProducerWritesPerEndpoint: limit, FillTimeout: 2 * time.Second,
	})
	done := make(chan error, count)
	put := func(i int) { done <- c.PutProducer(context.Background(), testSHAFor(i), []byte(fmt.Sprint(i))) }
	for i := 0; i < limit; i++ {
		go put(i)
	}
	for i := 0; i < limit; i++ {
		select {
		case <-entered:
		case <-time.After(3 * time.Second):
			t.Fatal("initial fills did not reach the node")
		}
	}
	for i := limit; i < count; i++ {
		go put(i)
	}
	select {
	case err := <-done:
		t.Fatalf("fill discarded while healthy writes hold the slots: %v", err)
	case <-time.After(50 * time.Millisecond):
	}
	unblock()
	for i := 0; i < count; i++ {
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("fill failed: %v", err)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("fill did not finish")
		}
	}
	if peak.Load() != limit {
		t.Fatalf("peak writes=%d, want %d", peak.Load(), limit)
	}
	for i := 0; i < count; i++ {
		blob, err := c.Get(context.Background(), testSHAFor(i))
		if err != nil || string(blob) != fmt.Sprint(i) {
			t.Fatalf("consumer chunk %d: blob=%q err=%v", i, blob, err)
		}
	}
	if m := c.Snapshot(); m.FillsStored != count || m.FillsSuppressed != 0 || m.FillErrors != 0 {
		t.Fatalf("unexpected fill outcomes: %+v", m)
	}
}

// Waiting is bounded and is not an endpoint failure. No request may reach the
// node after a cancelled wait, and shutdown must not leave waiters behind.
func TestFillAdmissionWaitStops(t *testing.T) {
	for _, reason := range []string{"budget", "caller", "close"} {
		t.Run(reason, func(t *testing.T) {
			var requests atomic.Int64
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests.Add(1)
				w.WriteHeader(http.StatusCreated)
			}))
			defer srv.Close()
			c := newTestClient(t, Config{
				Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "test",
				MaxConcurrentProducerWritesPerEndpoint: 1, FillTimeout: 80 * time.Millisecond,
			})
			ep := c.endpoints[0]
			ep.writes <- struct{}{} // another fill owns the only slot
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			done := make(chan error, 1)
			go func() { done <- c.PutProducer(ctx, testSHA, []byte("chunk")) }()
			select {
			case err := <-done:
				t.Fatalf("fill did not wait: %v", err)
			case <-time.After(20 * time.Millisecond):
			}
			switch reason {
			case "caller":
				cancel()
			case "close":
				c.Close()
			}
			select {
			case err := <-done:
				if reason == "caller" {
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("err=%v, want cancellation", err)
					}
				} else if !errors.Is(err, ErrUnavailable) {
					t.Fatalf("err=%v, want unavailable", err)
				}
			case <-time.After(time.Second):
				t.Fatal("wait exceeded its budget/shutdown")
			}
			<-ep.writes
			if requests.Load() != 0 || !ep.availableForFill(time.Now()) {
				t.Fatal("admission wait sent a request or poisoned endpoint health")
			}
			if reason == "budget" {
				if m := c.Snapshot(); m.FillsSuppressed != 1 || m.FillErrors != 0 {
					t.Fatalf("admission timeout is suppression, got %+v", m)
				}
				if err := c.PutProducer(ctx, testSHA, []byte("retry")); err != nil {
					t.Fatalf("slot not reusable: %v", err)
				}
			}
		})
	}
}

type admissionRoundTripper func(*http.Request) (*http.Response, error)

func (f admissionRoundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestFillAdmissionAndTransferShareBudget(t *testing.T) {
	remaining := make(chan time.Duration, 1)
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: "http://cache.invalid"}}, BearerToken: "test",
		MaxConcurrentProducerWritesPerEndpoint: 1, FillTimeout: 400 * time.Millisecond,
		HTTPClient: &http.Client{Transport: admissionRoundTripper(func(r *http.Request) (*http.Response, error) {
			deadline, _ := r.Context().Deadline()
			remaining <- time.Until(deadline)
			return &http.Response{StatusCode: http.StatusCreated, Body: io.NopCloser(http.NoBody), Header: make(http.Header)}, nil
		})},
	})
	ep := c.endpoints[0]
	ep.writes <- struct{}{}
	timer := time.AfterFunc(100*time.Millisecond, func() { <-ep.writes })
	defer timer.Stop()
	if err := c.PutProducer(context.Background(), testSHA, []byte("chunk")); err != nil {
		t.Fatal(err)
	}
	if left := <-remaining; left <= 0 || left > 350*time.Millisecond {
		t.Fatalf("HTTP budget=%s, must include time spent awaiting admission", left)
	}
}

func TestFillAdmissionRechecksSuppressionAfterWait(t *testing.T) {
	var requests atomic.Int64
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: "http://cache.invalid"}}, BearerToken: "test",
		MaxConcurrentProducerWritesPerEndpoint: 1, FillTimeout: time.Second,
		HTTPClient: &http.Client{Transport: admissionRoundTripper(func(r *http.Request) (*http.Response, error) {
			requests.Add(1)
			return &http.Response{StatusCode: http.StatusCreated, Body: http.NoBody, Header: make(http.Header)}, nil
		})},
	})
	ep := c.endpoints[0]
	ep.writes <- struct{}{}
	done := make(chan error, 1)
	go func() { done <- c.PutProducer(context.Background(), testSHA, []byte("chunk")) }()
	select {
	case err := <-done:
		t.Fatalf("fill did not wait: %v", err)
	case <-time.After(20 * time.Millisecond):
	}
	ep.fillFailure(time.Now(), fillFailureCapacity, c.openAfter, c.window)
	<-ep.writes
	select {
	case err := <-done:
		if !errors.Is(err, errFillSuppressed) {
			t.Fatalf("fill after suppression opened: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("fill did not finish")
	}
	if requests.Load() != 0 || len(ep.writes) != 0 {
		t.Fatal("suppressed fill reached the wire or leaked its slot")
	}
}

func TestFillAdmissionBackgroundFillWaitsForProducer(t *testing.T) {
	stored := make(chan struct{}, 1)
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: "http://cache.invalid"}}, BearerToken: "test",
		MaxConcurrentProducerWritesPerEndpoint: 1, FillTimeout: time.Second,
		HTTPClient: &http.Client{Transport: admissionRoundTripper(func(r *http.Request) (*http.Response, error) {
			stored <- struct{}{}
			return &http.Response{StatusCode: http.StatusCreated, Body: http.NoBody, Header: make(http.Header)}, nil
		})},
	})
	ep := c.endpoints[0]
	ep.writes <- struct{}{}
	if err := c.Put(context.Background(), testSHA, []byte("chunk")); err != nil {
		t.Fatal(err)
	}
	// Allow the worker to encounter producer contention. Its byte reservation
	// must stay held until the HTTP write finishes; it cannot silently drop an
	// already accepted read-through fill merely because a producer has a slot.
	time.Sleep(30 * time.Millisecond)
	if c.fillBytes.Load() != int64(len("chunk")) || c.Snapshot().FillsSuppressed != 0 {
		t.Fatal("accepted background fill was dropped while producer held the slot")
	}
	<-ep.writes
	select {
	case <-stored:
	case <-time.After(time.Second):
		t.Fatal("background fill never reached the node")
	}
	c.Close()
	if c.fillBytes.Load() != 0 || c.Snapshot().FillsStored != 1 {
		t.Fatal("background fill did not finish/release its byte reservation")
	}
}
