package regionalcache

import (
	"bytes"
	"context"
	"errors"
	"io"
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
		"platinum_regional_cache_client_aborts_total 0",
		"platinum_regional_cache_put_rejected_admission_total 0",
		"platinum_regional_cache_put_rejected_slots_total 0",
		"platinum_regional_cache_put_rejected_media_total 0",
		"platinum_regional_cache_put_rejected_verify_total 0",
		"platinum_regional_cache_put_rejected_capacity_total 0",
		"platinum_regional_cache_put_active 0",
		"platinum_regional_cache_put_peak 1",
		"platinum_regional_cache_put_limit 2",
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

// abortingResponseWriter fails the response write the way a vanished client
// does, cancelling the request context first so the handler sees the real
// ordering: the peer is gone, then the copy fails.
type abortingResponseWriter struct {
	header http.Header
	cancel context.CancelFunc
}

func (w *abortingResponseWriter) Header() http.Header { return w.header }
func (w *abortingResponseWriter) WriteHeader(int)     {}
func (w *abortingResponseWriter) Write([]byte) (int, error) {
	w.cancel()
	return 0, errors.New("connection reset by peer")
}

func TestClientAbortMidPutIsNeitherRejectionNorError(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	body := []byte("aborted-upload-body")
	ctx, cancel := context.WithCancel(context.Background())
	pr, pw := io.Pipe()
	req := httptest.NewRequest(http.MethodPut, "/v1/chunks/"+storeTestSHA(body), pr).WithContext(ctx)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	req.Header.Set("Content-Type", "application/octet-stream")
	go func() {
		_, _ = pw.Write(body[:4])
		cancel()
		_ = pw.CloseWithError(context.Canceled)
	}()
	rr := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rr, req)
	if rr.Code < 400 || rr.Code >= 500 {
		t.Fatalf("aborted PUT status=%d, want a 4xx", rr.Code)
	}
	if got := srv.clientAborts.Load(); got != 1 {
		t.Fatalf("client aborts=%d, want 1", got)
	}
	if got := srv.errors.Load(); got != 0 {
		t.Fatalf("a client hangup counted %d node errors", got)
	}
	if got := srv.rejected.Load(); got != 0 {
		t.Fatalf("a client hangup counted %d rejections", got)
	}
}

func TestClientAbortMidGetIsNotANodeError(t *testing.T) {
	store, srv := newTestHTTPServer(t, 256)
	body := []byte("aborted-download-body")
	sha := storeTestSHA(body)
	if _, _, err := store.Put(context.Background(), sha, bytes.NewReader(body)); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req := httptest.NewRequest(http.MethodGet, "/v1/chunks/"+sha, nil).WithContext(ctx)
	req.RemoteAddr = "127.0.0.1:12345"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	srv.Handler().ServeHTTP(&abortingResponseWriter{header: make(http.Header), cancel: cancel}, req)
	if got := srv.clientAborts.Load(); got != 1 {
		t.Fatalf("client aborts=%d, want 1", got)
	}
	if got := srv.errors.Load(); got != 0 {
		t.Fatalf("a client hangup counted %d node errors", got)
	}
	if got := srv.bytesServed.Load(); got != 0 {
		t.Fatalf("bytes served=%d for a transfer that never completed", got)
	}
}

func TestPutRejectionCountersSplitByReason(t *testing.T) {
	_, srv := newTestHTTPServer(t, 32)
	h := srv.Handler()
	oversize := bytes.Repeat([]byte("x"), 33)
	wrongBody := []byte("body-that-is-not-its-name")
	for _, tc := range []struct {
		name       string
		path       string
		body       []byte
		mediaType  string
		wantStatus int
		counter    func() uint64
	}{
		{
			name: "wrong media type", path: "/v1/chunks/" + storeTestSHA([]byte("ok")), body: []byte("ok"),
			mediaType: "application/json", wantStatus: http.StatusUnsupportedMediaType,
			counter: srv.rejectedPutMedia.Load,
		},
		{
			name: "declared body too large", path: "/v1/chunks/" + storeTestSHA(oversize), body: oversize,
			mediaType: "application/octet-stream", wantStatus: http.StatusRequestEntityTooLarge,
			counter: srv.rejectedPutMedia.Load,
		},
		{
			name: "body does not hash to its name", path: "/v1/chunks/" + storeTestSHA([]byte("other")), body: wrongBody,
			mediaType: "application/octet-stream", wantStatus: http.StatusUnprocessableEntity,
			counter: srv.rejectedPutVerify.Load,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before, beforeUmbrella := tc.counter(), srv.rejected.Load()
			req := httptest.NewRequest(http.MethodPut, tc.path, bytes.NewReader(tc.body))
			req.RemoteAddr = "127.0.0.1:12345"
			req.Header.Set("Authorization", "Bearer "+testCacheToken)
			req.Header.Set("Content-Type", tc.mediaType)
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != tc.wantStatus {
				t.Fatalf("status=%d want=%d body=%q", rr.Code, tc.wantStatus, rr.Body.String())
			}
			if got := tc.counter(); got != before+1 {
				t.Fatalf("reason counter=%d, want %d", got, before+1)
			}
			if got := srv.rejected.Load(); got != beforeUmbrella+1 {
				t.Fatalf("umbrella rejected=%d, want %d", got, beforeUmbrella+1)
			}
		})
	}
	if got := srv.rejectedPutMedia.Load(); got != 2 {
		t.Fatalf("media rejections=%d, want 2", got)
	}
	if got := srv.rejectedPutVerify.Load(); got != 1 {
		t.Fatalf("verify rejections=%d, want 1", got)
	}
	if got := srv.rejectedPutSlots.Load(); got != 0 {
		t.Fatalf("slot rejections=%d without any contention", got)
	}
	if got := srv.rejected.Load(); got != 3 {
		t.Fatalf("umbrella rejected=%d, want every reason counted once", got)
	}
	// A refusal is never a node fault: the errors counter must stay clean so it
	// keeps meaning what every operator assumes it means.
	if got := srv.errors.Load(); got != 0 {
		t.Fatalf("rejections raised the node error counter to %d", got)
	}

	// Slot exhaustion is the fourth reason and lives on its own counter.
	leader := []byte("slot-counter-leader")
	hold := make(chan struct{})
	saturated, entered := putSlotRig(t, 50*time.Millisecond, storeTestSHA(leader), hold)
	sh := saturated.Handler()
	leaderDone := make(chan struct{})
	var releaseLeader sync.Once
	release := func() {
		releaseLeader.Do(func() { close(hold) })
		<-leaderDone
	}
	t.Cleanup(release)
	go func() {
		defer close(leaderDone)
		_ = request(t, sh, http.MethodPut, "/v1/chunks/"+storeTestSHA(leader), leader, testCacheToken)
	}()
	<-entered
	follower := []byte("slot-counter-follower")
	if rr := request(t, sh, http.MethodPut, "/v1/chunks/"+storeTestSHA(follower), follower, testCacheToken); rr.Code != http.StatusServiceUnavailable {
		t.Fatalf("saturated status=%d", rr.Code)
	}
	if slots, umbrella, errs := saturated.rejectedPutSlots.Load(), saturated.rejected.Load(), saturated.errors.Load(); slots != 1 || umbrella != 1 || errs != 0 {
		t.Fatalf("slots=%d umbrella=%d errors=%d, want 1/1/0", slots, umbrella, errs)
	}
	release()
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
		if got := srv.rejectedPutSlots.Load(); got != 1 {
			t.Fatalf("put slot rejections=%d, want 1", got)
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

// writeAdmissionRig builds a node whose PUTs park inside the store verifier
// until hold closes, so a test can hold writes in the data plane and watch what
// that does to reads. readableSHA is exempt from the parking so there is
// something a GET can succeed on while every write is stuck.
func writeAdmissionRig(t *testing.T, data, gets, puts int, readableSHA string, hold <-chan struct{}) (*Server, <-chan string) {
	t.Helper()
	entered := make(chan string, 64)
	verify := func(ctx context.Context, sha string, encoded []byte) error {
		if err := rawVerifier(ctx, sha, encoded); err != nil {
			return err
		}
		if sha == readableSHA {
			return nil
		}
		entered <- sha
		select {
		case <-hold:
		case <-ctx.Done():
			return ctx.Err()
		}
		return nil
	}
	store, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 1 << 20, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
	}, verify)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
		MaxConcurrentData: data, MaxConcurrentGets: gets, MaxConcurrentPuts: puts,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Put(context.Background(), readableSHA, bytes.NewReader([]byte("readable-object"))); err != nil {
		t.Fatal(err)
	}
	return srv, entered
}

// THE INVERSION: putChunk waits for a write worker while holding a data slot, so
// a write flood used to be able to park a waiter in every one of the node's 640
// data slots and get reads refused at the outer gate — before they ever reached
// their own, entirely idle, 512-wide budget. Reads are the product; writes are
// disposable acceleration.
//
// The write pool here is deliberately WIDER than the derived write-admission
// bound (8 workers, bound 8-6=2), so anything refused was refused by the new
// gate and not by the old slot pool.
func TestWriteFloodCannotConsumeTheDataSlotsReadsNeed(t *testing.T) {
	readable := []byte("readable-object")
	readableSHA := storeTestSHA(readable)
	hold := make(chan struct{})
	release := sync.OnceFunc(func() { close(hold) })
	t.Cleanup(release)
	srv, entered := writeAdmissionRig(t, 8, 6, 8, readableSHA, hold)
	h := srv.Handler()
	if srv.writeLimit != 2 {
		t.Fatalf("write admission limit=%d, want MaxConcurrentData-MaxConcurrentGets = 2", srv.writeLimit)
	}

	// Fill the write share, and confirm it is filled before flooding.
	var leaders sync.WaitGroup
	for i := 0; i < int(srv.writeLimit); i++ {
		body := []byte("parked-write-" + string(rune('a'+i)))
		leaders.Add(1)
		go func() {
			defer leaders.Done()
			_ = request(t, h, http.MethodPut, "/v1/chunks/"+storeTestSHA(body), body, testCacheToken)
		}()
	}
	for i := 0; i < int(srv.writeLimit); i++ {
		select {
		case <-entered:
		case <-time.After(2 * time.Second):
			t.Fatal("parked writes did not reach the store")
		}
	}

	const overflow = 18
	for i := 0; i < overflow; i++ {
		body := []byte("flood-write-" + string(rune('a'+i)))
		rr := request(t, h, http.MethodPut, "/v1/chunks/"+storeTestSHA(body), body, testCacheToken)
		if rr.Code != http.StatusServiceUnavailable || rr.Header().Get("Retry-After") != "1" {
			t.Fatalf("flood %d status=%d retry-after=%q, want the same 503+Retry-After the data gate uses",
				i, rr.Code, rr.Header().Get("Retry-After"))
		}
	}

	// The whole point: eighteen refused writes are holding nothing.
	if active := srv.activeData.Load(); active != srv.writeLimit {
		t.Fatalf("data slots held during a write flood=%d, want exactly the write share %d", active, srv.writeLimit)
	}
	if got := srv.activeGets.Load(); got != 0 {
		t.Fatalf("active gets=%d before any read was issued", got)
	}
	rr := request(t, h, http.MethodGet, "/v1/chunks/"+readableSHA, nil, testCacheToken)
	if rr.Code != http.StatusOK || !bytes.Equal(rr.Body.Bytes(), readable) {
		t.Fatalf("read during a write flood status=%d body=%q — writes are starving reads", rr.Code, rr.Body.Bytes())
	}

	if got := srv.rejectedPutAdmission.Load(); got != overflow {
		t.Fatalf("write admission rejections=%d, want %d", got, overflow)
	}
	if got := srv.rejected.Load(); got != overflow {
		t.Fatalf("umbrella rejected=%d, want the admission refusals counted under it too", got)
	}
	for name, got := range map[string]uint64{
		"put slot":    srv.rejectedPutSlots.Load(),
		"data":        srv.rejectedData.Load(),
		"get":         srv.rejectedGets.Load(),
		"node errors": srv.errors.Load(),
	} {
		if got != 0 {
			t.Fatalf("%s counter=%d; an admission refusal must not be attributed to it", name, got)
		}
	}
	if peak := srv.peakWrites.Load(); peak != srv.writeLimit {
		t.Fatalf("peak concurrent writes=%d, want the bound %d", peak, srv.writeLimit)
	}
	metrics := request(t, h, http.MethodGet, "/metrics", nil, testCacheToken).Body.String()
	for _, want := range []string{
		"platinum_regional_cache_put_rejected_admission_total 18",
		"platinum_regional_cache_write_limit 2",
		"platinum_regional_cache_write_peak 2",
	} {
		if !strings.Contains(metrics, want) {
			t.Fatalf("metrics missing %q:\n%s", want, metrics)
		}
	}
	release()
	leaders.Wait()
	if active := srv.activeWrites.Load(); active != 0 {
		t.Fatalf("active writes after drain=%d", active)
	}
}

// An operator who sets the two limits equal has reserved the whole data plane
// for reads. Taken literally that is a node that can never be filled, which is
// not a cache; it clamps to one serial write instead.
func TestEqualDataAndGetLimitsStillAdmitOneWrite(t *testing.T) {
	readable := []byte("readable-object")
	hold := make(chan struct{})
	close(hold) // nothing parks; every write runs to completion
	srv, _ := writeAdmissionRig(t, 4, 4, 4, storeTestSHA(readable), hold)
	if srv.writeLimit != 1 {
		t.Fatalf("write admission limit=%d with equal data/get limits, want the clamp to 1", srv.writeLimit)
	}
	body := []byte("serial-write")
	if rr := request(t, srv.Handler(), http.MethodPut, "/v1/chunks/"+storeTestSHA(body), body, testCacheToken); rr.Code != http.StatusCreated {
		t.Fatalf("write status=%d body=%q, want the clamped bound to still admit writes", rr.Code, rr.Body.String())
	}
	if got := srv.rejectedPutAdmission.Load(); got != 0 {
		t.Fatalf("uncontended write refused %d times", got)
	}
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

// The whole reason ErrFilesystemFloor wraps ErrCapacity. A sentinel outside
// that chain lands in writePutError's default branch, which answers 500 — and
// the host client reads 500 as a transport fault worth retrying, so a node
// refusing writes because its filesystem is full would be hammered by every
// host in the region instead of being left alone.
func TestServerFloorRefusalIs507NotAnInternalError(t *testing.T) {
	store, err := NewStore(StoreConfig{
		Root: t.TempDir(), CapacityBytes: 4096, MaxObjectBytes: 256,
		HighWatermark: .8, LowWatermark: .5,
		DiskAvailableBytes: func(string) (int64, error) { return 1 << 40, nil },
		DiskTotalBytes:     func(string) (int64, error) { return 1 << 40, nil },
		// One inode short of the 1% floor on a 120M-inode table.
		DiskInodes: func(string) (int64, int64, error) { return 1_199_999, 120_000_000, nil },
	}, rawVerifier)
	if err != nil {
		t.Fatal(err)
	}
	srv, err := NewServer(ServerConfig{
		Store: store, BearerToken: testCacheToken, LegacyStaticMode: true,
		MaxConcurrentData: 8, MaxConcurrentGets: 4, MaxConcurrentPuts: 2,
	})
	if err != nil {
		t.Fatal(err)
	}
	body := bytes.Repeat([]byte("a"), 64)
	rr := request(t, srv.Handler(), http.MethodPut, "/v1/chunks/"+storeTestSHA(body), body, testCacheToken)
	if rr.Code != http.StatusInsufficientStorage {
		t.Fatalf("PUT below the filesystem floor = %d %q, want 507", rr.Code, rr.Body.String())
	}

	// The narrower reason is counted, and the established capacity counter keeps
	// counting it too so an existing dashboard does not go blind.
	m := srv.Metrics()
	if m.RejectedPutFloor != 1 || m.RejectedPutCapacity != 1 || m.Rejected != 1 || m.Errors != 0 {
		t.Fatalf("metrics after a floor refusal = %+v", m)
	}
}
