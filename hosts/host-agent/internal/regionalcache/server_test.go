package regionalcache

import (
	"bytes"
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

const testCacheToken = "cache-token-with-enough-entropy"

func newTestHTTPServer(t *testing.T, max int64) (*Store, *Server) {
	t.Helper()
	s := newTestStore(t, 4096, max, nil)
	h, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	return s, h
}

func request(t *testing.T, h http.Handler, method, target string, body []byte, token string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, bytes.NewReader(body))
	req.RemoteAddr = "127.0.0.1:12345"
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if method == http.MethodPut {
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	return rr
}

type blockingResponseWriter struct {
	header  http.Header
	entered chan<- struct{}
	release <-chan struct{}
}

func (w *blockingResponseWriter) Header() http.Header { return w.header }
func (w *blockingResponseWriter) WriteHeader(int)     {}
func (w *blockingResponseWriter) Write(p []byte) (int, error) {
	w.entered <- struct{}{}
	<-w.release
	return len(p), nil
}

func TestServerHealthReadinessAndLoopbackOnlyMetrics(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	for _, path := range []string{"/healthz", "/readyz"} {
		if rr := request(t, h, http.MethodGet, path, nil, ""); rr.Code != http.StatusOK {
			t.Fatalf("%s status = %d", path, rr.Code)
		}
	}
	rr := request(t, h, http.MethodGet, "/metrics", nil, "")
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "platinum_regional_cache_capacity_bytes") {
		t.Fatalf("metrics status=%d body=%q", rr.Code, rr.Body.String())
	}
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	req.RemoteAddr = "10.0.0.8:12345"
	remote := httptest.NewRecorder()
	h.ServeHTTP(remote, req)
	if remote.Code != http.StatusNotFound {
		t.Fatalf("remote metrics status=%d", remote.Code)
	}
}

func TestServerAuthenticatedPutGetAndImmutableDuplicate(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	body := []byte("encoded-object")
	sha := storeTestSHA(body)
	path := "/v1/chunks/" + sha
	if rr := request(t, h, http.MethodPut, path, body, "wrong"); rr.Code != http.StatusUnauthorized {
		t.Fatalf("wrong token status = %d", rr.Code)
	}
	if rr := request(t, h, http.MethodPut, path, body, testCacheToken); rr.Code != http.StatusCreated {
		t.Fatalf("first put status=%d body=%q", rr.Code, rr.Body.String())
	}
	if rr := request(t, h, http.MethodPut, path, body, testCacheToken); rr.Code != http.StatusNoContent {
		t.Fatalf("duplicate put status=%d body=%q", rr.Code, rr.Body.String())
	}
	rr := request(t, h, http.MethodGet, path, nil, testCacheToken)
	if rr.Code != http.StatusOK || !bytes.Equal(rr.Body.Bytes(), body) {
		t.Fatalf("get status=%d body=%q", rr.Code, rr.Body.Bytes())
	}
	if got := rr.Header().Get("Cache-Control"); !strings.Contains(got, "immutable") {
		t.Fatalf("Cache-Control = %q", got)
	}
	if got := rr.Header().Get("X-Content-SHA256"); got != sha {
		t.Fatalf("X-Content-SHA256 = %q", got)
	}
}

func TestServerRejectsMalformedTraversalUppercaseOversizeAndWrongHash(t *testing.T) {
	_, srv := newTestHTTPServer(t, 32)
	h := srv.Handler()
	badPaths := []string{
		"/v1/chunks/not-a-sha",
		"/v1/chunks/" + strings.ToUpper(storeTestSHA([]byte("x"))),
		"/v1/chunks/" + storeTestSHA([]byte("x")) + "/extra",
	}
	for _, path := range badPaths {
		if rr := request(t, h, http.MethodGet, path, nil, testCacheToken); rr.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d", path, rr.Code)
		}
	}
	large := bytes.Repeat([]byte("x"), 33)
	if rr := request(t, h, http.MethodPut, "/v1/chunks/"+storeTestSHA(large), large, testCacheToken); rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize status=%d body=%q", rr.Code, rr.Body.String())
	}
	body := []byte("wrong-body")
	if rr := request(t, h, http.MethodPut, "/v1/chunks/"+storeTestSHA([]byte("other")), body, testCacheToken); rr.Code != http.StatusUnprocessableEntity {
		t.Fatalf("wrong hash status=%d body=%q", rr.Code, rr.Body.String())
	}
}

func TestServerHonorsInjectedEncodedVerifier(t *testing.T) {
	called := false
	verify := func(_ context.Context, sha string, encoded []byte) error {
		called = true
		if sha != strings.Repeat("a", 64) || string(encoded) != "wire-v2" {
			t.Fatalf("verifier got sha=%q encoded=%q", sha, encoded)
		}
		return nil
	}
	s, err := NewStore(StoreConfig{Root: t.TempDir(), CapacityBytes: 1024, MaxObjectBytes: 64, HighWatermark: .8, LowWatermark: .5}, verify)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 1})
	if err != nil {
		t.Fatal(err)
	}
	rr := request(t, srv.Handler(), http.MethodPut, "/v1/chunks/"+strings.Repeat("a", 64), []byte("wire-v2"), testCacheToken)
	if rr.Code != http.StatusCreated || !called {
		t.Fatalf("status=%d verifierCalled=%v body=%q", rr.Code, called, rr.Body.String())
	}
}

func TestServerMissingChunkAndMethodBounds(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	path := "/v1/chunks/" + storeTestSHA([]byte("missing"))
	if rr := request(t, h, http.MethodGet, path, nil, testCacheToken); rr.Code != http.StatusNotFound {
		t.Fatalf("missing status = %d", rr.Code)
	}
	if rr := request(t, h, http.MethodDelete, path, nil, testCacheToken); rr.Code != http.StatusMethodNotAllowed {
		t.Fatalf("delete status = %d", rr.Code)
	}
	if rr := request(t, h, http.MethodPost, "/healthz", nil, ""); rr.Code != http.StatusMethodNotAllowed {
		t.Fatalf("health POST status = %d", rr.Code)
	}
}

func TestServerMetricsCountTraffic(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	body := []byte("metrics-body")
	path := "/v1/chunks/" + storeTestSHA(body)
	_ = request(t, h, http.MethodPut, path, body, testCacheToken)
	_ = request(t, h, http.MethodGet, path, nil, testCacheToken)
	rr := request(t, h, http.MethodGet, "/metrics", nil, testCacheToken)
	for _, want := range []string{
		"platinum_regional_cache_put_requests_total 1",
		"platinum_regional_cache_get_requests_total 1",
		"platinum_regional_cache_hits_total 1",
		"platinum_regional_cache_bytes_stored_total 12",
		"platinum_regional_cache_bytes_served_total 12",
	} {
		if !strings.Contains(rr.Body.String(), want) {
			t.Fatalf("metrics missing %q:\n%s", want, rr.Body.String())
		}
	}
}

func TestServerRejectsGetBurstBeyondDescriptorBudget(t *testing.T) {
	store, srv := newTestHTTPServer(t, 256)
	body := []byte("bounded-get-body")
	sha := storeTestSHA(body)
	if _, _, err := store.Put(context.Background(), sha, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	path := "/v1/chunks/" + sha
	entered := make(chan struct{}, cap(srv.getSlots))
	release := make(chan struct{})
	var admitted sync.WaitGroup
	for i := 0; i < cap(srv.getSlots); i++ {
		admitted.Add(1)
		go func() {
			defer admitted.Done()
			req := httptest.NewRequest(http.MethodGet, path, nil)
			req.RemoteAddr = "127.0.0.1:12345"
			req.Header.Set("Authorization", "Bearer "+testCacheToken)
			srv.Handler().ServeHTTP(&blockingResponseWriter{header: make(http.Header), entered: entered, release: release}, req)
		}()
	}
	for i := 0; i < cap(srv.getSlots); i++ {
		select {
		case <-entered:
		case <-time.After(time.Second):
			t.Fatal("admitted GET did not reach response write")
		}
	}
	const overflow = 50
	for i := 0; i < overflow; i++ {
		rr := request(t, srv.Handler(), http.MethodGet, path, nil, testCacheToken)
		if rr.Code != http.StatusServiceUnavailable || rr.Header().Get("Retry-After") != "1" {
			t.Fatalf("overflow %d status=%d retry-after=%q", i, rr.Code, rr.Header().Get("Retry-After"))
		}
	}
	close(release)
	admitted.Wait()
	if peak := srv.peakGets.Load(); peak != int64(cap(srv.getSlots)) {
		t.Fatalf("peak active GETs=%d, want limit %d", peak, cap(srv.getSlots))
	}
	if active := srv.activeGets.Load(); active != 0 {
		t.Fatalf("active GETs after drain=%d", active)
	}
	if rejected := srv.rejectedGets.Load(); rejected != overflow {
		t.Fatalf("rejected GETs=%d, want %d", rejected, overflow)
	}
}

func TestServerBoundsDataPlaneBeforeAuthorizationAndKeepsHealthResponsive(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	for i := 0; i < cap(srv.dataSlots); i++ {
		srv.dataSlots <- struct{}{}
	}
	t.Cleanup(func() {
		for i := 0; i < cap(srv.dataSlots); i++ {
			<-srv.dataSlots
		}
	})
	path := "/v1/chunks/" + storeTestSHA([]byte("missing"))
	for i := 0; i < 50; i++ {
		rr := request(t, srv.Handler(), http.MethodGet, path, nil, "invalid-token")
		if rr.Code != http.StatusServiceUnavailable {
			t.Fatalf("overflow %d status=%d, want pre-auth 503", i, rr.Code)
		}
	}
	if rr := request(t, srv.Handler(), http.MethodGet, "/healthz", nil, ""); rr.Code != http.StatusOK {
		t.Fatalf("health status=%d while data plane saturated", rr.Code)
	}
	if got := srv.authFailures.Load(); got != 0 {
		t.Fatalf("authorization ran %d times beyond outer data cap", got)
	}
	if got := srv.rejectedData.Load(); got != 50 {
		t.Fatalf("rejected data=%d, want 50", got)
	}
}

func TestServerCoalescesDuplicatePutBurstBeforeWorkerAdmission(t *testing.T) {
	leaderBody := []byte("coalesced-leader")
	leaderSHA := storeTestSHA(leaderBody)
	leaderEntered := make(chan struct{})
	releaseLeader := make(chan struct{})
	var leaderVerifications atomic.Int32
	verify := func(ctx context.Context, sha string, encoded []byte) error {
		if sha == leaderSHA {
			if leaderVerifications.Add(1) != 1 {
				return errors.New("duplicate body reached verifier")
			}
			close(leaderEntered)
			select {
			case <-releaseLeader:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return rawVerifier(ctx, sha, encoded)
	}
	store, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
	}, verify)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
		MaxConcurrentData: 128, MaxConcurrentGets: 4, MaxConcurrentPuts: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	h := srv.Handler()
	leaderResult := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		leaderResult <- request(t, h, http.MethodPut, "/v1/chunks/"+leaderSHA, leaderBody, testCacheToken)
	}()
	<-leaderEntered

	const duplicates = 100
	duplicateResults := make(chan int, duplicates)
	var duplicateWG sync.WaitGroup
	for i := 0; i < duplicates; i++ {
		duplicateWG.Add(1)
		go func() {
			defer duplicateWG.Done()
			rr := request(t, h, http.MethodPut, "/v1/chunks/"+leaderSHA, leaderBody, testCacheToken)
			duplicateResults <- rr.Code
		}()
	}
	duplicateWG.Wait()
	close(duplicateResults)
	for status := range duplicateResults {
		if status != http.StatusAccepted {
			t.Fatalf("duplicate status=%d, want accepted", status)
		}
	}

	unrelated := []byte("unrelated-fill")
	rr := request(t, h, http.MethodPut, "/v1/chunks/"+storeTestSHA(unrelated), unrelated, testCacheToken)
	if rr.Code != http.StatusCreated {
		t.Fatalf("unrelated fill status=%d body=%q", rr.Code, rr.Body.String())
	}
	close(releaseLeader)
	if rr := <-leaderResult; rr.Code != http.StatusCreated {
		t.Fatalf("leader status=%d body=%q", rr.Code, rr.Body.String())
	}
	if got := leaderVerifications.Load(); got != 1 {
		t.Fatalf("leader verifier calls=%d, want 1", got)
	}
	if got := srv.coalescedPuts.Load(); got != duplicates {
		t.Fatalf("coalesced puts=%d, want %d", got, duplicates)
	}
}

// putSlotRig builds a single-write-slot server whose leader PUT parks inside
// the store verifier until hold closes, so a follower PUT has to contend for
// the one slot. It returns the server and a channel closed once the leader owns
// the slot.
func putSlotRig(t *testing.T, wait time.Duration, leaderSHA string, hold <-chan struct{}) (*Server, <-chan struct{}) {
	t.Helper()
	entered := make(chan struct{})
	var once sync.Once
	verify := func(ctx context.Context, sha string, encoded []byte) error {
		if sha == leaderSHA {
			once.Do(func() { close(entered) })
			select {
			case <-hold:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		return rawVerifier(ctx, sha, encoded)
	}
	store, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
	}, verify)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
		MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 1,
		PutSlotWait: wait,
	})
	if err != nil {
		t.Fatal(err)
	}
	return srv, entered
}

func TestPutSlotExhaustionWaitsBeforeRejecting(t *testing.T) {
	leader := []byte("slot-leader-body")
	leaderSHA := storeTestSHA(leader)
	follower := []byte("slot-follower-body")
	followerPath := "/v1/chunks/" + storeTestSHA(follower)

	t.Run("slot freed inside the wait admits the follower", func(t *testing.T) {
		hold := make(chan struct{})
		srv, entered := putSlotRig(t, time.Second, leaderSHA, hold)
		h := srv.Handler()
		go func() { _ = request(t, h, http.MethodPut, "/v1/chunks/"+leaderSHA, leader, testCacheToken) }()
		<-entered
		go func() {
			time.Sleep(50 * time.Millisecond)
			close(hold)
		}()
		rr := request(t, h, http.MethodPut, followerPath, follower, testCacheToken)
		if rr.Code != http.StatusCreated {
			t.Fatalf("follower status=%d body=%q, want the wait to admit it", rr.Code, rr.Body.String())
		}
		if got := srv.rejected.Load(); got != 0 {
			t.Fatalf("rejected=%d while the slot was only briefly busy", got)
		}
		if peak := srv.peakPuts.Load(); peak != 1 {
			t.Fatalf("peak active PUTs=%d, want the configured limit 1", peak)
		}
		if active := srv.activePuts.Load(); active != 0 {
			t.Fatalf("active PUTs after drain=%d", active)
		}
	})

	t.Run("slot never freed refuses only after the wait", func(t *testing.T) {
		const wait = 150 * time.Millisecond
		hold := make(chan struct{})
		t.Cleanup(func() { close(hold) })
		srv, entered := putSlotRig(t, wait, leaderSHA, hold)
		h := srv.Handler()
		go func() { _ = request(t, h, http.MethodPut, "/v1/chunks/"+leaderSHA, leader, testCacheToken) }()
		<-entered
		started := time.Now()
		rr := request(t, h, http.MethodPut, followerPath, follower, testCacheToken)
		elapsed := time.Since(started)
		if rr.Code != http.StatusServiceUnavailable || rr.Header().Get("Retry-After") != "1" {
			t.Fatalf("follower status=%d retry-after=%q", rr.Code, rr.Header().Get("Retry-After"))
		}
		if elapsed < wait {
			t.Fatalf("refused after %s, want at least the %s admission wait", elapsed, wait)
		}
		if got := srv.rejected.Load(); got != 1 {
			t.Fatalf("rejected=%d, want 1", got)
		}
		if got := srv.errors.Load(); got != 0 {
			t.Fatalf("saturation counted %d node errors", got)
		}
	})

	t.Run("zero wait restores the instant refusal", func(t *testing.T) {
		hold := make(chan struct{})
		t.Cleanup(func() { close(hold) })
		srv, entered := putSlotRig(t, 0, leaderSHA, hold)
		h := srv.Handler()
		go func() { _ = request(t, h, http.MethodPut, "/v1/chunks/"+leaderSHA, leader, testCacheToken) }()
		<-entered
		started := time.Now()
		rr := request(t, h, http.MethodPut, followerPath, follower, testCacheToken)
		if rr.Code != http.StatusServiceUnavailable {
			t.Fatalf("follower status=%d, want the legacy instant refusal", rr.Code)
		}
		if elapsed := time.Since(started); elapsed > 100*time.Millisecond {
			t.Fatalf("instant refusal took %s", elapsed)
		}
	})
}

func TestNewServerRejectsUnsafeConfiguration(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	for _, cfg := range []ServerConfig{
		{BearerToken: testCacheToken, MaxConcurrentData: 2, MaxConcurrentGets: 1, MaxConcurrentPuts: 1},
		{Store: s, MaxConcurrentData: 2, MaxConcurrentGets: 1, MaxConcurrentPuts: 1},
		{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 2, MaxConcurrentPuts: 1},
		{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 2, MaxConcurrentGets: 1},
		{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 1, MaxConcurrentGets: 2, MaxConcurrentPuts: 1},
		{Store: s, BearerToken: testCacheToken, LegacyStaticMode: true, MaxConcurrentData: 2, MaxConcurrentGets: 1, MaxConcurrentPuts: 1, PutSlotWait: -time.Second},
	} {
		if _, err := NewServer(cfg); err == nil {
			t.Fatalf("NewServer(%+v) succeeded", cfg)
		}
	}
}
