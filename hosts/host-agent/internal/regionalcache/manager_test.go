package regionalcache

import (
	"context"
	"crypto/sha256"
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

// TestErrDisabledIsDependencyNeutral pins ErrDisabled to the same
// dependency-neutral shape as ErrMiss/fs.ErrNotExist: a caller that cannot
// import this package (cas) must still be able to classify "never granted"
// without string matching.
func TestErrDisabledIsDependencyNeutral(t *testing.T) {
	if !errors.Is(ErrDisabled, errors.ErrUnsupported) {
		t.Fatalf("ErrDisabled = %v, want errors.Is(err, errors.ErrUnsupported)", ErrDisabled)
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

// TestManagerUpdateWithZeroEndpointsClearsDynamic covers the "endpoints: []"
// wire path the control plane uses to turn L2 off for one host: an explicit
// empty slice, not a missing field, and it must disable the dynamic client
// on this very call rather than waiting for the grant to expire.
func TestManagerUpdateWithZeroEndpointsClearsDynamic(t *testing.T) {
	var calls atomic.Int64
	srv := cacheMarkerServer("dynamic", &calls)
	defer srv.Close()
	manager := NewManager(nil)
	t.Cleanup(manager.Close)

	if err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: srv.URL}}, Grant: "grant",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Get(context.Background(), testSHA); err != nil {
		t.Fatalf("dynamic client not adopted: %v", err)
	}

	if err := manager.Update(DynamicConfig{Endpoints: nil, Grant: "grant-2", GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123"}); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Get(context.Background(), testSHA); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Get after zero-endpoint update = %v, want ErrDisabled", err)
	}
}

// TestManagerPinChangeWithUnchangedEndpointsSwapsClient is the direct
// regression test for the bug the contract called out: Update used to
// fingerprint topology by URL+weight only, so a changed pin on an otherwise
// identical endpoint list hit the "same topology, refresh bearer in place"
// branch and kept the OLD Client — meaning the OLD pinned Transport, meaning
// a rotated (or attacker-controlled) key would still be trusted. Trust
// material must be part of the fingerprint.
func TestManagerPinChangeWithUnchangedEndpointsSwapsClient(t *testing.T) {
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()
	correctPin := sha256Pin(t, srv)
	wrongPin, err := ParseSPKIPin(strings.Repeat("33", 32))
	if err != nil {
		t.Fatal(err)
	}

	manager := NewManager(nil)
	t.Cleanup(manager.Close)
	cfg := DynamicConfig{
		Endpoints: []Endpoint{{URL: srv.URL, Pins: []SPKIPin{wrongPin}}}, Grant: "grant-1",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	}
	if err := manager.Update(cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Get(context.Background(), testSHA); err == nil {
		t.Fatal("Get succeeded with a pin that does not match the server's cert")
	}

	// Same URL, same weight, ONLY the pin changes. Without the fingerprint
	// fix this hits the unchanged-topology fast path and keeps serving with
	// the stale (wrong) pinned transport, so Get would still fail here.
	cfg.Endpoints = []Endpoint{{URL: srv.URL, Pins: []SPKIPin{correctPin}}}
	cfg.Grant = "grant-2"
	if err := manager.Update(cfg); err != nil {
		t.Fatal(err)
	}
	if _, err := manager.Get(context.Background(), testSHA); err != nil {
		t.Fatalf("Get after pin correction = %v, want success — the client was not rebuilt for the new pin", err)
	}
}

func sha256Pin(t *testing.T, srv *httptest.Server) SPKIPin {
	t.Helper()
	cert := srv.Certificate()
	if cert == nil {
		t.Fatal("test server has no certificate")
	}
	return sha256.Sum256(cert.RawSubjectPublicKeyInfo)
}

func TestManagerHasStaticCredentials(t *testing.T) {
	if (*Manager)(nil).HasStaticCredentials() {
		t.Fatal("nil manager reports static credentials")
	}
	discovery := NewManager(nil)
	defer discovery.Close()
	if discovery.HasStaticCredentials() {
		t.Fatal("discovery-only manager reports static credentials")
	}
	static := NewManager(managerClient(t, "http://127.0.0.1:0", "tok"))
	defer static.Close()
	if !static.HasStaticCredentials() {
		t.Fatal("manager built with a static client does not report it")
	}
}

func TestManagerVetoDynamicIsPermanentAndSurvivesNilReceiver(t *testing.T) {
	var nilManager *Manager
	nilManager.VetoDynamic() // must not panic
	manager := NewManager(nil)
	t.Cleanup(manager.Close)
	manager.VetoDynamic()
	if err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: "http://127.0.0.1:1"}}, Grant: "grant",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host",
	}); err != nil {
		t.Fatalf("vetoed Update returned an error instead of a silent no-op: %v", err)
	}
	if _, err := manager.Get(context.Background(), testSHA); !errors.Is(err, ErrDisabled) {
		t.Fatalf("Get after vetoed Update = %v, want ErrDisabled", err)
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

// Ready is what vold asks before a fast ack: false with no ring (a region
// without an L2), true once a ring is granted, false again when the ring is
// cleared, and false after Close.
func TestManagerReadyFollowsTheSelectedRing(t *testing.T) {
	var nilManager *Manager
	if nilManager.Ready() {
		t.Fatal("a nil manager is ready")
	}
	manager := NewManager(nil)
	if manager.Ready() {
		t.Fatal("a manager without a ring is ready")
	}
	if _, err := manager.PutPinned(context.Background(), testSHA, []byte("x"), time.Now().Add(time.Minute)); !errors.Is(err, ErrDisabled) {
		t.Fatalf("not ready, yet a pinned write got err=%v, want ErrDisabled", err)
	}
	var calls atomic.Int64
	server := cacheMarkerServer("dynamic", &calls)
	defer server.Close()
	if err := manager.Update(DynamicConfig{
		Endpoints: []Endpoint{{URL: server.URL}}, Grant: "signed-grant",
		GrantExpiresAt: time.Now().Add(time.Minute), HostID: "host_123",
	}); err != nil {
		t.Fatal(err)
	}
	if !manager.Ready() {
		t.Fatal("a manager with a granted ring is not ready")
	}
	manager.ClearDynamic()
	if manager.Ready() {
		t.Fatal("ready after its only ring was cleared")
	}
	manager.Close()
	if manager.Ready() {
		t.Fatal("ready after Close")
	}
}
