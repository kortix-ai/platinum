package regionalcache

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testSHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func newTestClient(t *testing.T, cfg Config) *Client {
	t.Helper()
	// The CI controller runs many test lanes on one box, so a local httptest
	// request can take far longer than the 200ms PRODUCTION RequestTimeout — that
	// load-sensitivity flaked TestRankedEviction…'s PUT on the deploy controller
	// (2026-10-13, "context deadline exceeded") and gated CP deploys. Give tests a
	// generous budget unless one pins a timeout on purpose to exercise it.
	if cfg.RequestTimeout == 0 {
		cfg.RequestTimeout = 10 * time.Second
	}
	// Producer PUTs (PutProducer) run under FillTimeout, not RequestTimeout: its 2s
	// production default flaked the same test the same way on a loaded controller
	// (2026-10-15 23:02, "put t1: … context deadline exceeded" after 4.3 s). Tests
	// that exercise the fill budget pin FillTimeout themselves.
	if cfg.FillTimeout == 0 {
		cfg.FillTimeout = 10 * time.Second
	}
	c, err := NewClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(c.Close)
	return c
}

func TestClientGetHitUsesBearerAndReadsBoundedBlob(t *testing.T) {
	blob := []byte("encoded-cas")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chunks/"+testSHA {
			t.Fatalf("path=%s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer secret" {
			t.Fatalf("authorization missing")
		}
		_, _ = w.Write(blob)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret"})
	got, err := c.Get(context.Background(), testSHA)
	if err != nil || string(got) != string(blob) {
		t.Fatalf("got=%q err=%v", got, err)
	}
	if m := c.Snapshot(); m.Hits != 1 || m.BytesRead != uint64(len(blob)) {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestClientSendsSignedGrantHostBindingHeader(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("Authorization"); got != "Bearer signed-grant" {
			t.Fatalf("authorization=%q", got)
		}
		if got := r.Header.Get("X-Platinum-Host-ID"); got != "host_123" {
			t.Fatalf("host id=%q", got)
		}
		_, _ = io.WriteString(w, "ok")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "signed-grant", HostID: "host_123"})
	if _, err := c.Get(context.Background(), testSHA); err != nil {
		t.Fatal(err)
	}
}

func TestClientGetFallsThroughOwnerMissToAlternate(t *testing.T) {
	miss := httptest.NewServer(http.NotFoundHandler())
	defer miss.Close()
	hit := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, "ok") }))
	defer hit.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: miss.URL}, {URL: hit.URL}}, BearerToken: "secret", MaxReadNodes: 2,
	})
	got, err := c.Get(context.Background(), testSHA)
	if err != nil || string(got) != "ok" {
		t.Fatalf("got=%q err=%v", got, err)
	}
}

func TestClientRejectsOversizeAndTimesOut(t *testing.T) {
	oversize := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, strings.Repeat("x", 9))
	}))
	defer oversize.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: oversize.URL}}, BearerToken: "secret", MaxBlobBytes: 8,
	})
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("expected oversize error")
	}

	slow := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(100 * time.Millisecond)
		_, _ = io.WriteString(w, "late")
	}))
	defer slow.Close()
	c2 := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: slow.URL}}, BearerToken: "secret", RequestTimeout: 10 * time.Millisecond,
	})
	if _, err := c2.Get(context.Background(), testSHA); err == nil {
		t.Fatal("expected timeout")
	}
}

func TestCircuitBreakerSkipsAfterFailures(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret", OpenAfter: 1, OpenFor: time.Minute,
	})
	_, _ = c.Get(context.Background(), testSHA)
	_, _ = c.Get(context.Background(), testSHA)
	if calls.Load() != 1 {
		t.Fatalf("calls=%d", calls.Load())
	}
	if c.Snapshot().CircuitSkips != 1 {
		t.Fatalf("metrics=%+v", c.Snapshot())
	}
}

func TestDefaultCircuitOpenDurationMatchesOperatorContract(t *testing.T) {
	c := newTestClient(t, Config{
		Endpoints:   []Endpoint{{URL: "http://127.0.0.1:8082"}},
		BearerToken: "secret",
	})
	if c.openFor != 30*time.Second {
		t.Fatalf("default breaker open duration = %s, want 30s", c.openFor)
	}
}

func TestCorruptSuccessFeedsCircuitHealthBeforeCountingHit(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, "corrupt")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret", OpenAfter: 1, OpenFor: time.Minute,
	})
	c.SetVerifier(func(string, []byte) ([]byte, error) { return nil, errors.New("sha mismatch") })
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("corrupt response accepted")
	}
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("open circuit returned success")
	}
	if calls.Load() != 1 {
		t.Fatalf("calls=%d, want one request before circuit opened", calls.Load())
	}
	m := c.Snapshot()
	if m.Hits != 0 || m.Corruptions != 1 || m.CircuitSkips != 1 {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestGetVerifiedReturnsDecodedBytesWithoutASecondFetch(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		_, _ = io.WriteString(w, "encoded")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret"})
	c.SetVerifier(func(_ string, blob []byte) ([]byte, error) {
		if string(blob) != "encoded" {
			t.Fatalf("verifier blob=%q", blob)
		}
		return []byte("decoded"), nil
	})
	blob, decoded, err := c.GetVerified(context.Background(), testSHA)
	if err != nil || string(blob) != "encoded" || string(decoded) != "decoded" {
		t.Fatalf("blob=%q decoded=%q err=%v", blob, decoded, err)
	}
	if calls.Load() != 1 {
		t.Fatalf("calls=%d, want one", calls.Load())
	}
}

// A slow hit is a hit. Counting it against the endpoint opened the circuit
// after three slow hits in a burst and sent the rest of a materialization to
// S3: one prod host logged 210 L2 hits, 0 misses, then 1,404 skipped reads of
// one template.
func TestSlowSuccessDoesNotOpenTheCircuit(t *testing.T) {
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		time.Sleep(10 * time.Millisecond)
		_, _ = io.WriteString(w, "ok")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		SlowThreshold: time.Millisecond, OpenAfter: 1, OpenFor: time.Minute,
	})
	for i := 0; i < 3; i++ {
		if _, err := c.Get(context.Background(), testSHA); err != nil {
			t.Fatalf("read %d: %v (a slow hit opened the circuit)", i, err)
		}
	}
	m := c.Snapshot()
	if calls.Load() != 3 || m.Hits != 3 || m.SlowResponses != 3 || m.CircuitSkips != 0 {
		t.Fatalf("calls=%d metrics=%+v", calls.Load(), m)
	}
}

func TestPutIsAsyncAndQueueBounded(t *testing.T) {
	release := make(chan struct{})
	stored := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			t.Fatalf("method=%s", r.Method)
		}
		<-release
		stored <- struct{}{}
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret", FillQueue: 1, FillWorkers: 1,
	})
	start := time.Now()
	if err := c.Put(context.Background(), testSHA, []byte("blob")); err != nil {
		t.Fatal(err)
	}
	if time.Since(start) > 25*time.Millisecond {
		t.Fatal("Put blocked on network")
	}
	close(release)
	select {
	case <-stored:
	case <-time.After(time.Second):
		t.Fatal("fill was not stored")
	}
}

func TestFillQueueHasByteBudgetIncludingActiveWorker(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPut {
			t.Fatalf("method=%s", r.Method)
		}
		entered <- struct{}{}
		<-release
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c, err := NewClient(Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		MaxBlobBytes: 4, FillQueue: 4, FillQueueBytes: 5, FillWorkers: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Put(context.Background(), testSHA, []byte("1234")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("fill worker did not start")
	}
	if err := c.Put(context.Background(), strings.Repeat("b", 64), []byte("12")); !errors.Is(err, ErrQueueFull) {
		t.Fatalf("second Put error=%v, want byte-budget queue full", err)
	}
	if got := c.fillBytes.Load(); got != 4 {
		t.Fatalf("reserved fill bytes=%d, want active worker's 4", got)
	}
	close(release)
	c.Close()
	if got := c.fillBytes.Load(); got != 0 {
		t.Fatalf("reserved fill bytes after Close=%d", got)
	}
}

func TestDuplicatePendingFillsCoalesceBeforeCopyOrNetwork(t *testing.T) {
	var puts atomic.Int64
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		puts.Add(1)
		entered <- struct{}{}
		<-release
		w.WriteHeader(http.StatusCreated)
	}))
	defer srv.Close()
	c, err := NewClient(Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		MaxBlobBytes: 8, FillQueue: 4, FillQueueBytes: 16, FillWorkers: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Put(context.Background(), testSHA, []byte("first")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("fill worker did not start")
	}
	if err := c.Put(context.Background(), testSHA, []byte("second")); err != nil {
		t.Fatalf("coalesced Put returned %v", err)
	}
	if got := c.fillBytes.Load(); got != int64(len("first")) {
		t.Fatalf("coalesced fill retained bytes=%d", got)
	}
	close(release)
	c.Close()
	if puts.Load() != 1 || c.Snapshot().FillsCoalesced != 1 {
		t.Fatalf("puts=%d metrics=%+v", puts.Load(), c.Snapshot())
	}
}

func TestBackgroundFillCannotResetForegroundReadFailures(t *testing.T) {
	var getCalls atomic.Int64
	putDone := make(chan struct{}, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			getCalls.Add(1)
			w.WriteHeader(http.StatusInternalServerError)
		case http.MethodPut:
			putDone <- struct{}{}
			w.WriteHeader(http.StatusCreated)
		}
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		OpenAfter: 2, OpenFor: time.Minute,
		MaxBlobBytes: 64, FillQueue: 1, FillQueueBytes: 64, FillWorkers: 1,
	})
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("a failing read succeeded")
	}
	if err := c.Put(context.Background(), testSHA, []byte("fill")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-putDone:
	case <-time.After(time.Second):
		t.Fatal("background fill did not complete")
	}
	_, _ = c.Get(context.Background(), testSHA)
	_, _ = c.Get(context.Background(), testSHA)
	if getCalls.Load() != 2 {
		t.Fatalf("GET calls=%d, want two before open circuit: the fill between them reset the read failures", getCalls.Load())
	}
}

func TestRejectedBackgroundFillsCannotOpenHealthyReadCircuit(t *testing.T) {
	var gets, puts atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			puts.Add(1)
			http.Error(w, "write saturated", http.StatusServiceUnavailable)
			return
		}
		gets.Add(1)
		_, _ = io.WriteString(w, "ok")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		OpenAfter: 1, OpenFor: time.Minute, MaxBlobBytes: 64,
		FillQueue: 4, FillQueueBytes: 64, FillWorkers: 1,
	})
	for i := 0; i < 3; i++ {
		if err := c.Put(context.Background(), strings.Repeat(string(rune('b'+i)), 64), []byte("fill")); err != nil {
			t.Fatal(err)
		}
	}
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		m := c.Snapshot()
		if m.FillErrors+m.FillsSuppressed >= 3 {
			break
		}
		time.Sleep(time.Millisecond)
	}
	if _, err := c.Get(context.Background(), testSHA); err != nil {
		t.Fatalf("healthy GET skipped after PUT failures: %v", err)
	}
	if gets.Load() != 1 || c.Snapshot().CircuitSkips != 0 {
		t.Fatalf("gets=%d metrics=%+v", gets.Load(), c.Snapshot())
	}
	if puts.Load() != 1 {
		t.Fatalf("write suppression allowed %d failed PUTs, want one", puts.Load())
	}
	// One attempt failed; the rest were never offered. Those are different
	// events and are counted separately.
	if m := c.Snapshot(); m.FillErrors != 1 || m.FillsSuppressed != 2 {
		t.Fatalf("metrics=%+v, want 1 attempted failure and 2 suppressed", m)
	}
}

func TestSlotRefusalOpensOnlyBriefFillWindow(t *testing.T) {
	// An admission refusal is the node saying "not right now", and it answers
	// with Retry-After: 1. The suppression window must match that promise
	// rather than the much longer capacity window.
	if defaultFillRefusalOpenFor != time.Second {
		t.Fatalf("admission suppression window = %s, want the node's Retry-After: 1", defaultFillRefusalOpenFor)
	}
	if defaultFillRefusalOpenFor >= defaultFillOpenFor {
		t.Fatalf("admission window %s is not shorter than the capacity window %s", defaultFillRefusalOpenFor, defaultFillOpenFor)
	}
	var puts atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		puts.Add(1)
		w.Header().Set("Retry-After", "1")
		http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		FillTimeout: time.Second, MaxBlobBytes: 64,
	})
	if err := c.PutProducer(context.Background(), testSHA, []byte("fill")); err == nil {
		t.Fatal("refused producer fill returned success")
	}
	if err := c.PutProducer(context.Background(), strings.Repeat("b", 64), []byte("fill-2")); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("fill inside the refusal window = %v, want ErrUnavailable", err)
	}
	if puts.Load() != 1 {
		t.Fatalf("network PUTs during the refusal window = %d, want 1", puts.Load())
	}
	// The window is jittered, so wait out the longest one it can produce.
	time.Sleep(longestJitteredWindow(defaultFillRefusalOpenFor) + 100*time.Millisecond)
	if err := c.PutProducer(context.Background(), strings.Repeat("c", 64), []byte("fill-3")); errors.Is(err, ErrUnavailable) {
		t.Fatal("fill was still suppressed after the brief refusal window elapsed")
	}
	if puts.Load() != 2 {
		t.Fatalf("network PUTs after the refusal window = %d, want 2", puts.Load())
	}
	if m := c.Snapshot(); m.FillErrors != 2 || m.FillsSuppressed != 1 || m.FillsStored != 0 {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestCapacityRefusalOpensFullFillWindow(t *testing.T) {
	// 507 means the disk is full: no other chunk will fare better, so back off
	// for the whole window on the very first refusal.
	if defaultFillOpenFor != 30*time.Second {
		t.Fatalf("capacity suppression window = %s, want 30s", defaultFillOpenFor)
	}
	var puts atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		puts.Add(1)
		http.Error(w, "cache capacity exhausted", http.StatusInsufficientStorage)
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		FillTimeout: time.Second, MaxBlobBytes: 64,
	})
	if err := c.PutProducer(context.Background(), testSHA, []byte("fill")); err == nil {
		t.Fatal("full node returned success")
	}
	time.Sleep(longestJitteredWindow(defaultFillRefusalOpenFor) + 100*time.Millisecond)
	if err := c.PutProducer(context.Background(), strings.Repeat("b", 64), []byte("fill-2")); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("fill after a capacity refusal = %v, want the long window's ErrUnavailable", err)
	}
	if puts.Load() != 1 {
		t.Fatalf("network PUTs after a capacity refusal = %d, want 1", puts.Load())
	}
	if m := c.Snapshot(); m.FillErrors != 1 || m.FillsSuppressed != 1 {
		t.Fatalf("metrics=%+v", m)
	}
}

// blockingFillServer answers the first `failures` PUTs by never responding, so
// the client's own fill budget produces a real transport-class failure, then
// serves every later PUT normally.
func blockingFillServer(t *testing.T, failures int64) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	puts := &atomic.Int64{}
	block := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if puts.Add(1) <= failures {
			select {
			case <-block:
			case <-r.Context().Done():
			}
			return
		}
		w.WriteHeader(http.StatusCreated)
	}))
	t.Cleanup(func() {
		close(block)
		srv.Close()
	})
	return srv, puts
}

func TestSingleTransportFailureDoesNotOpenFillWindow(t *testing.T) {
	srv, puts := blockingFillServer(t, 1)
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		FillTimeout: 50 * time.Millisecond, MaxBlobBytes: 64, OpenAfter: 3,
	})
	if err := c.PutProducer(context.Background(), testSHA, []byte("fill")); err == nil {
		t.Fatal("timed-out producer fill returned success")
	}
	if err := c.PutProducer(context.Background(), strings.Repeat("b", 64), []byte("fill-2")); err != nil {
		t.Fatalf("one transport failure suppressed the next fill: %v", err)
	}
	if puts.Load() != 2 {
		t.Fatalf("network PUTs=%d, want both attempted", puts.Load())
	}
	if m := c.Snapshot(); m.FillErrors != 1 || m.FillsStored != 1 || m.FillsSuppressed != 0 {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestFillWindowOpensAfterConsecutiveFailures(t *testing.T) {
	const openAfter = 3
	srv, puts := blockingFillServer(t, openAfter)
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		FillTimeout: 50 * time.Millisecond, MaxBlobBytes: 64, OpenAfter: openAfter,
	})
	for i := 0; i < openAfter; i++ {
		sha := strings.Repeat(string(rune('a'+i)), 64)
		if err := c.PutProducer(context.Background(), sha, []byte("fill")); err == nil {
			t.Fatalf("fill %d returned success", i)
		}
	}
	if puts.Load() != openAfter {
		t.Fatalf("network PUTs=%d, want every failure attempted", puts.Load())
	}
	err := c.PutProducer(context.Background(), strings.Repeat("f", 64), []byte("fill"))
	if !errors.Is(err, ErrUnavailable) {
		t.Fatalf("fill after %d consecutive failures = %v, want ErrUnavailable", openAfter, err)
	}
	if puts.Load() != openAfter {
		t.Fatalf("suppressed fill still reached the network: PUTs=%d", puts.Load())
	}
	// The suppressed call is not an endpoint failure: it never happened.
	if m := c.Snapshot(); m.FillErrors != openAfter || m.FillsSuppressed != 1 {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestProducerFillIsSynchronousAndWriteFailureDoesNotOpenReadCircuit(t *testing.T) {
	var gets, puts atomic.Int64
	putEntered := make(chan struct{})
	releasePut := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodPut:
			puts.Add(1)
			close(putEntered)
			<-releasePut
			http.Error(w, "full", http.StatusInsufficientStorage)
		case http.MethodGet:
			gets.Add(1)
			_, _ = io.WriteString(w, "ok")
		}
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		RequestTimeout: time.Second, MaxBlobBytes: 64,
	})

	fillDone := make(chan error, 1)
	go func() { fillDone <- c.PutProducer(context.Background(), testSHA, []byte("fill")) }()
	select {
	case <-putEntered:
	case <-time.After(time.Second):
		t.Fatal("producer fill did not reach cache node")
	}
	select {
	case err := <-fillDone:
		t.Fatalf("producer fill returned before the cache response: %v", err)
	default:
	}
	close(releasePut)
	if err := <-fillDone; err == nil {
		t.Fatal("rejected producer fill returned success")
	}

	// A capacity refusal (507) is the one class that stands the endpoint down
	// on its first occurrence: the next producer PUT is skipped without a
	// second network round trip, while the healthy foreground read stays usable.
	if err := c.PutProducer(context.Background(), strings.Repeat("b", 64), []byte("fill-2")); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("suppressed producer fill error = %v, want ErrUnavailable", err)
	}
	if _, err := c.Get(context.Background(), testSHA); err != nil {
		t.Fatalf("write failure opened healthy read circuit: %v", err)
	}
	if puts.Load() != 1 || gets.Load() != 1 {
		t.Fatalf("puts=%d gets=%d, want 1/1", puts.Load(), gets.Load())
	}
	if m := c.Snapshot(); m.FillErrors != 1 || m.FillsSuppressed != 1 {
		t.Fatalf("metrics=%+v, want one attempted failure and one suppressed", m)
	}
}

func TestProducerFillUsesFillTimeoutNotRequestTimeout(t *testing.T) {
	// One node, one latency: 300 ms is beyond the foreground read budget and
	// well inside the fill budget. The read is meant to give up and fall
	// through to S3; the write has no fallback and must be allowed to land.
	const serverLatency = 300 * time.Millisecond
	var puts, gets atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(serverLatency)
		switch r.Method {
		case http.MethodPut:
			puts.Add(1)
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			gets.Add(1)
			_, _ = io.WriteString(w, "ok")
		}
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		RequestTimeout: 200 * time.Millisecond, FillTimeout: 2 * time.Second,
		MaxBlobBytes: 64,
	})
	if err := c.PutProducer(context.Background(), testSHA, []byte("fill")); err != nil {
		t.Fatalf("producer fill inside the write budget failed: %v", err)
	}
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("foreground read beyond the read budget returned success")
	}
	if puts.Load() != 1 || gets.Load() != 0 {
		t.Fatalf("puts=%d gets(completed)=%d, want 1/0", puts.Load(), gets.Load())
	}
	if m := c.Snapshot(); m.FillsStored != 1 || m.FillErrors != 0 {
		t.Fatalf("metrics=%+v", m)
	}
}

func TestPerEndpointReadAdmissionPreventsBurstOversubscription(t *testing.T) {
	var active, peak atomic.Int64
	var admitted sync.Once
	full := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		current := active.Add(1)
		defer active.Add(-1)
		for previous := peak.Load(); current > previous && !peak.CompareAndSwap(previous, current); previous = peak.Load() {
		}
		if current == 2 {
			admitted.Do(func() { close(full) })
		}
		<-release
		_, _ = io.WriteString(w, "ok")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		MaxConcurrentReadsPerEndpoint: 2,
		RequestTimeout:                time.Second,
		SlowThreshold:                 time.Second,
	})

	const callers = 24
	errs := make(chan error, callers)
	var wg sync.WaitGroup
	wg.Add(callers)
	for i := 0; i < callers; i++ {
		go func() {
			defer wg.Done()
			_, err := c.Get(context.Background(), testSHA)
			errs <- err
		}()
	}
	select {
	case <-full:
	case <-time.After(time.Second):
		t.Fatal("read admission limit was not reached")
	}
	time.Sleep(25 * time.Millisecond)
	if got := peak.Load(); got != 2 {
		t.Fatalf("peak active GETs=%d, want configured limit 2", got)
	}
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("admitted GET failed: %v", err)
		}
	}
	if got := peak.Load(); got != 2 {
		t.Fatalf("final peak active GETs=%d, want 2", got)
	}
}

// testSHAFor builds distinct, well-formed lowercase-hex chunk ids. Repeating a
// letter is the obvious way to do it and silently produces invalid ids past 'f'.
func testSHAFor(n int) string { return fmt.Sprintf("%064x", n+1) }

func TestProducerWriteAdmissionDefaultsToTheReadBound(t *testing.T) {
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: "http://127.0.0.1:8082"}}, BearerToken: "secret"})
	if got := cap(c.endpoints[0].writes); got != defaultProducerWritesPerEndpoint {
		t.Fatalf("default per-endpoint write bound=%d, want %d", got, defaultProducerWritesPerEndpoint)
	}
	if _, err := NewClient(Config{
		Endpoints: []Endpoint{{URL: "http://127.0.0.1:8082"}}, BearerToken: "secret",
		MaxConcurrentProducerWritesPerEndpoint: 1025,
	}); err == nil {
		t.Fatal("an unbounded per-endpoint write concurrency was accepted")
	}
}

func TestHalfOpenBurstAdmitsExactlyOneProbe(t *testing.T) {
	var calls atomic.Int64
	probeEntered := make(chan struct{})
	releaseProbe := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		call := calls.Add(1)
		if call == 1 {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		close(probeEntered)
		<-releaseProbe
		_, _ = io.WriteString(w, "ok")
	}))
	defer srv.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret",
		OpenAfter: 1, OpenFor: 10 * time.Millisecond,
	})
	_, _ = c.Get(context.Background(), testSHA)
	time.Sleep(15 * time.Millisecond)
	const callers = 50
	start := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(callers)
	for i := 0; i < callers; i++ {
		go func() {
			defer wg.Done()
			<-start
			_, _ = c.Get(context.Background(), testSHA)
		}()
	}
	close(start)
	select {
	case <-probeEntered:
	case <-time.After(time.Second):
		t.Fatal("half-open probe did not start")
	}
	// Keep the probe in flight while every other caller observes probing=true.
	time.Sleep(25 * time.Millisecond)
	close(releaseProbe)
	wg.Wait()
	if calls.Load() != 2 {
		t.Fatalf("network calls=%d, want initial failure plus one half-open probe", calls.Load())
	}
	if skips := c.Snapshot().CircuitSkips; skips != callers-1 {
		t.Fatalf("circuit skips=%d, want %d", skips, callers-1)
	}
}

func shortestJitteredWindow(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (1 - windowJitterFraction))
}

func longestJitteredWindow(d time.Duration) time.Duration {
	return time.Duration(float64(d) * (1 + windowJitterFraction))
}

// A fixed suppression window makes every host in the region back off for the
// same interval and come back at the same instant, so the node refuses the whole
// wall again and the sawtooth sharpens with every host added. Spreading each
// window per client is what breaks the lockstep.
func TestSuppressionWindowsAreJittered(t *testing.T) {
	window := newWindowJitter(rand.NewSource(1))
	const draws = 200
	seen := make(map[time.Duration]struct{}, draws)
	for i := 0; i < draws; i++ {
		for _, base := range []time.Duration{defaultFillRefusalOpenFor, defaultFillOpenFor, defaultOpenFor} {
			got := window(base)
			if got < shortestJitteredWindow(base) || got > longestJitteredWindow(base) {
				t.Fatalf("window(%s)=%s, outside the +/-%.0f%% band", base, got, windowJitterFraction*100)
			}
			if base == defaultFillOpenFor {
				seen[got] = struct{}{}
			}
		}
	}
	// Lockstep is the failure mode; identical draws would reproduce it exactly.
	if len(seen) < draws/2 {
		t.Fatalf("only %d distinct windows in %d draws — the fleet would still retry together", len(seen), draws)
	}
	if got := window(0); got != 0 {
		t.Fatalf("window(0)=%s, want a disabled window left disabled", got)
	}

	// Deterministic for a pinned source, so a test can reason about a schedule.
	a, b := newWindowJitter(rand.NewSource(7)), newWindowJitter(rand.NewSource(7))
	for i := 0; i < 8; i++ {
		if x, y := a(defaultFillOpenFor), b(defaultFillOpenFor); x != y {
			t.Fatalf("injected source is not deterministic: %s != %s", x, y)
		}
	}
	// And per client: two clients must not share a schedule.
	c := newWindowJitter(rand.NewSource(8))
	if x, y := newWindowJitter(rand.NewSource(7))(defaultFillOpenFor), c(defaultFillOpenFor); x == y {
		t.Fatalf("two differently seeded clients drew the identical window %s", x)
	}
}

func TestRefusalAndReadCircuitWindowsLandInsideTheJitterBand(t *testing.T) {
	refusing := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPut {
			// An admission refusal, as the node sends one: with Retry-After.
			w.Header().Set("Retry-After", "1")
			http.Error(w, "too many concurrent puts", http.StatusServiceUnavailable)
			return
		}
		http.Error(w, "down", http.StatusServiceUnavailable)
	}))
	defer refusing.Close()
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: refusing.URL}}, BearerToken: "secret",
		FillTimeout: time.Second, MaxBlobBytes: 64,
		OpenAfter: 1, OpenFor: time.Minute,
		jitterSource: rand.NewSource(20260819),
	})
	ep := c.endpoints[0]

	started := time.Now()
	if err := c.PutProducer(context.Background(), testSHA, []byte("fill")); err == nil {
		t.Fatal("refused producer fill returned success")
	}
	ep.mu.Lock()
	fillOpen := ep.fillOpenUntil.Sub(started)
	ep.mu.Unlock()
	if fillOpen < shortestJitteredWindow(defaultFillRefusalOpenFor) || fillOpen > longestJitteredWindow(defaultFillRefusalOpenFor) {
		t.Fatalf("admission suppression window=%s, want inside the band around %s", fillOpen, defaultFillRefusalOpenFor)
	}

	started = time.Now()
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("failing read returned success")
	}
	ep.mu.Lock()
	readOpen := ep.openUntil.Sub(started)
	ep.mu.Unlock()
	if readOpen < shortestJitteredWindow(time.Minute) || readOpen > longestJitteredWindow(time.Minute) {
		t.Fatalf("read circuit window=%s, want inside the band around 1m", readOpen)
	}
}

func TestValidationAndEndpointSafety(t *testing.T) {
	if _, err := NewClient(Config{}); err != ErrDisabled {
		t.Fatalf("empty endpoints err=%v", err)
	}
	if _, err := NewClient(Config{Endpoints: []Endpoint{{URL: "https://user:pass@example.test"}}, BearerToken: "x"}); err == nil {
		t.Fatal("expected endpoint credential rejection")
	}
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: "https://example.test"}}, BearerToken: "x"})
	if _, err := c.Get(context.Background(), strings.ToUpper(testSHA)); err == nil {
		t.Fatal("uppercase sha accepted")
	}
}

// PROD 2026-10-15: GC-starved nodes ran past the 200 ms read budget, three
// timeouts stood each endpoint down for the full 30 s window, and ~72k timeouts
// became ~10.9M reads sent to S3. A slow node is busy, not gone: once it answers
// in time again, reads must reach it within the short busy window.
func TestReadTimeoutsOpenOnlyTheShortBusyWindow(t *testing.T) {
	var slow atomic.Bool
	slow.Store(true)
	var calls atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if slow.Load() {
			select {
			case <-time.After(5 * time.Second):
			case <-r.Context().Done():
			}
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()
	// The production budget, so the recovered read has room to answer even
	// under -race on a loaded machine; slow reads still overrun it by seconds.
	c := newTestClient(t, Config{
		Endpoints: []Endpoint{{URL: srv.URL}}, BearerToken: "secret", RequestTimeout: defaultRequestTimeout,
	})
	for i := 0; i < defaultOpenAfter; i++ {
		if _, err := c.Get(context.Background(), testSHA); !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("read %d err=%v, want a timeout", i, err)
		}
	}
	slow.Store(false)
	time.Sleep(longestJitteredWindow(defaultReadSlowOpenFor) + 100*time.Millisecond)
	before := calls.Load()
	if _, err := c.Get(context.Background(), testSHA); !errors.Is(err, ErrMiss) {
		t.Fatalf("read after the node recovered err=%v, want it to reach the node (ErrMiss); "+
			"metrics=%+v", err, c.Snapshot())
	}
	if calls.Load() == before {
		t.Fatal("the recovered node was never asked: three timeouts are still standing it down")
	}
}

// A dead node with pooled connections times out instead of refusing, so it
// must not keep the 1 s busy window forever: each probe that also times out
// doubles the window up to the full one, and any answered read resets it.
func TestSlowWindowBacksOffToFullWhenNothingAnswers(t *testing.T) {
	ep := &endpointState{}
	now := time.Now()
	for i := 0; i < defaultOpenAfter-1; i++ {
		ep.slowFailure(now, defaultOpenAfter, time.Second, 30*time.Second, noJitter)
	}
	want := []time.Duration{1, 2, 4, 8, 16, 30, 30}
	for i, w := range want {
		ep.slowFailure(now, defaultOpenAfter, time.Second, 30*time.Second, noJitter)
		if got := ep.openUntil.Sub(now); got != w*time.Second {
			t.Fatalf("slow window %d = %s, want %s", i, got, w*time.Second)
		}
	}
	ep.success()
	for i := 0; i < defaultOpenAfter; i++ {
		ep.slowFailure(now, defaultOpenAfter, time.Second, 30*time.Second, noJitter)
	}
	if got := ep.openUntil.Sub(now); got != time.Second {
		t.Fatalf("after an answered read the next slow window = %s, want 1s", got)
	}
}
