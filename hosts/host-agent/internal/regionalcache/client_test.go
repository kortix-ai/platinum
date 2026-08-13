package regionalcache

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const testSHA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func newTestClient(t *testing.T, cfg Config) *Client {
	t.Helper()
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

func TestSlowSuccessFeedsCircuitHealth(t *testing.T) {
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
	if _, err := c.Get(context.Background(), testSHA); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Get(context.Background(), testSHA); err == nil {
		t.Fatal("open circuit returned success")
	}
	m := c.Snapshot()
	if calls.Load() != 1 || m.Hits != 1 || m.SlowResponses != 1 || m.CircuitSkips != 1 {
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
