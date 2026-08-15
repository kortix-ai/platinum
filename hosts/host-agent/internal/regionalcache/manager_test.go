package regionalcache

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func cacheMarkerServer(marker string, calls *atomic.Int64) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Header.Get("Authorization") == "" {
			http.Error(w, "missing auth", http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(marker))
	}))
}

func managerClient(t *testing.T, endpoint, token string) *Client {
	t.Helper()
	c, err := NewClient(Config{
		Endpoints: []Endpoint{{URL: endpoint}}, BearerToken: token,
		FillWorkers: 1, FillQueue: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestManagerDynamicPrecedenceClearAndExpiryFallback(t *testing.T) {
	var staticCalls, dynamicCalls atomic.Int64
	staticServer := cacheMarkerServer("static", &staticCalls)
	defer staticServer.Close()
	dynamicServer := cacheMarkerServer("dynamic", &dynamicCalls)
	defer dynamicServer.Close()

	manager := NewManager(managerClient(t, staticServer.URL, "static-token"))
	t.Cleanup(manager.Close)
	if err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: dynamicServer.URL}}, Grant: "signed-grant",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	}); err != nil {
		t.Fatal(err)
	}
	got, err := manager.Get(context.Background(), testSHA)
	if err != nil || string(got) != "dynamic" {
		t.Fatalf("dynamic get=%q err=%v", got, err)
	}

	manager.ClearDynamic()
	got, err = manager.Get(context.Background(), testSHA)
	if err != nil || string(got) != "static" {
		t.Fatalf("static get=%q err=%v", got, err)
	}

	if err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: dynamicServer.URL}}, Grant: "signed-grant-2",
		GrantExpiresAt: time.Now().Add(2100 * time.Millisecond), HostID: "host_123",
	}); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2200 * time.Millisecond)
	got, err = manager.Get(context.Background(), testSHA)
	if err != nil || string(got) != "static" {
		t.Fatalf("expired fallback=%q err=%v", got, err)
	}
	if staticCalls.Load() < 2 || dynamicCalls.Load() != 1 {
		t.Fatalf("static calls=%d dynamic calls=%d", staticCalls.Load(), dynamicCalls.Load())
	}
}

func TestManagerRejectsUnsafeGrantAndUpdateAfterClose(t *testing.T) {
	manager := NewManager(nil)
	if err := manager.Update(DynamicConfig{Endpoints: []Endpoint{{URL: "http://127.0.0.1"}}, Grant: "grant", GrantExpiresAt: time.Now().Add(time.Second), HostID: "host"}); err == nil {
		t.Fatal("near-expiry grant accepted")
	}
	manager.Close()
	err := manager.Update(DynamicConfig{Endpoints: []Endpoint{{URL: "http://127.0.0.1"}}, Grant: "grant", GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host"})
	if !errors.Is(err, ErrDisabled) {
		t.Fatalf("update after close err=%v", err)
	}
	if _, err := manager.Get(context.Background(), testSHA); !errors.Is(err, ErrDisabled) {
		t.Fatalf("get after close err=%v", err)
	}
	if err := manager.Update(DynamicConfig{}); !errors.Is(err, ErrDisabled) {
		t.Fatalf("empty update after close err=%v", err)
	}
}

func TestStaticManagerRejectsSignedDiscovery(t *testing.T) {
	manager := NewStaticManager(nil)
	defer manager.Close()
	err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: "http://127.0.0.1:8082"}},
		Grant:     "signed-grant", GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	})
	if err == nil || !strings.Contains(err.Error(), "legacy static mode") {
		t.Fatalf("signed update in static mode error = %v", err)
	}
}

func TestManagerRefreshesGrantForUnchangedTopologyBeforeExpiry(t *testing.T) {
	var authorization atomic.Value
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authorization.Store(r.Header.Get("Authorization"))
		_, _ = w.Write([]byte("ok"))
	}))
	defer server.Close()
	manager := NewManager(nil)
	t.Cleanup(manager.Close)

	update := func(grant string, expires time.Time) {
		t.Helper()
		if err := manager.Update(DynamicConfig{
			Endpoints: []Endpoint{{URL: server.URL}}, Grant: grant,
			GrantExpiresAt: expires, HostID: "host_123",
		}); err != nil {
			t.Fatal(err)
		}
	}
	getAuth := func() string {
		t.Helper()
		if _, err := manager.Get(context.Background(), testSHA); err != nil {
			t.Fatal(err)
		}
		return authorization.Load().(string)
	}

	update("grant-1", time.Now().Add(time.Minute))
	if got := getAuth(); got != "Bearer grant-1" {
		t.Fatalf("initial authorization=%q", got)
	}
	// A heartbeat with the same topology refreshes authorization in place. This
	// preserves breaker/counter state while adopting every short-lived grant.
	update("grant-2", time.Now().Add(time.Minute))
	if got := getAuth(); got != "Bearer grant-2" {
		t.Fatalf("fresh authorization was not adopted in place: %q", got)
	}

	// Install a near-refresh-boundary grant, then prove the next heartbeat swaps
	// it before expiry even though endpoints did not change.
	manager.mu.Lock()
	manager.dynamicExpires = time.Now().Add(10 * time.Second)
	manager.mu.Unlock()
	update("grant-3", time.Now().Add(time.Minute))
	if got := getAuth(); got != "Bearer grant-3" {
		t.Fatalf("authorization was not refreshed before expiry: %q", got)
	}
	if got := manager.Snapshot().Hits; got != 3 {
		t.Fatalf("grant refresh reset metrics: hits=%d", got)
	}
}

func TestManagerGrantRefreshDoesNotWaitForSlowRead(t *testing.T) {
	requestStarted := make(chan struct{})
	releaseRequest := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(requestStarted)
		<-releaseRequest
		_, _ = w.Write([]byte("ok"))
	}))
	defer server.Close()

	manager := NewManager(nil)
	t.Cleanup(manager.Close)
	cfg := DynamicConfig{
		Endpoints: []Endpoint{{URL: server.URL}}, Grant: "grant-1",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
		HTTPClientConfig: &Config{RequestTimeout: 5 * time.Second},
	}
	if err := manager.Update(cfg); err != nil {
		t.Fatal(err)
	}

	readDone := make(chan error, 1)
	go func() {
		_, err := manager.Get(context.Background(), testSHA)
		readDone <- err
	}()
	<-requestStarted

	refreshDone := make(chan error, 1)
	go func() {
		cfg.Grant = "grant-2"
		refreshDone <- manager.Update(cfg)
	}()
	select {
	case err := <-refreshDone:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(250 * time.Millisecond):
		t.Fatal("grant refresh waited for an in-flight cache read")
	}

	close(releaseRequest)
	if err := <-readDone; err != nil {
		t.Fatal(err)
	}
}

func TestManagerConcurrentGetSwapClearAndClose(t *testing.T) {
	var firstCalls, secondCalls atomic.Int64
	first := cacheMarkerServer("first", &firstCalls)
	defer first.Close()
	second := cacheMarkerServer("second", &secondCalls)
	defer second.Close()
	manager := NewManager(managerClient(t, first.URL, "static"))

	var wg sync.WaitGroup
	stop := make(chan struct{})
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					_, _ = manager.Get(context.Background(), testSHA)
				}
			}
		}()
	}
	for i := 0; i < 50; i++ {
		if err := manager.Update(DynamicConfig{
			Endpoints: []Endpoint{{URL: second.URL}}, Grant: "grant",
			GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
		}); err != nil {
			t.Fatal(err)
		}
		manager.ClearDynamic()
	}
	manager.Close()
	close(stop)
	wg.Wait()
	if firstCalls.Load()+secondCalls.Load() == 0 {
		t.Fatal("concurrent test issued no requests")
	}
}

func TestNilManagerFailsOpenWithoutPanicking(t *testing.T) {
	var manager *Manager
	if _, err := manager.Get(context.Background(), testSHA); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Get error = %v, want ErrDisabled", err)
	}
	if err := manager.Put(context.Background(), testSHA, []byte("blob")); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Put error = %v, want ErrDisabled", err)
	}
	if got := manager.Snapshot(); got != (Metrics{}) {
		t.Fatalf("Snapshot = %+v, want zero metrics", got)
	}
	manager.Close()
}
