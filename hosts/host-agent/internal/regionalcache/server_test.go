package regionalcache

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const testCacheToken = "cache-token-with-enough-entropy"

func newTestHTTPServer(t *testing.T, max int64) (*Store, *Server) {
	t.Helper()
	s := newTestStore(t, 4096, max, nil)
	h, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, MaxConcurrentPuts: 2})
	if err != nil {
		t.Fatal(err)
	}
	return s, h
}

func request(t *testing.T, h http.Handler, method, target string, body []byte, token string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, target, bytes.NewReader(body))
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

func TestServerHealthReadinessAndAuthenticatedMetrics(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	for _, path := range []string{"/healthz", "/readyz"} {
		if rr := request(t, h, http.MethodGet, path, nil, ""); rr.Code != http.StatusOK {
			t.Fatalf("%s status = %d", path, rr.Code)
		}
	}
	if rr := request(t, h, http.MethodGet, "/metrics", nil, ""); rr.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated metrics status = %d", rr.Code)
	}
	rr := request(t, h, http.MethodGet, "/metrics", nil, testCacheToken)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), "platinum_regional_cache_capacity_bytes") {
		t.Fatalf("metrics status=%d body=%q", rr.Code, rr.Body.String())
	}
}

func TestServerAuthenticatedPutGetAndImmutableDuplicate(t *testing.T) {
	_, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	body := []byte("encoded-object")
	sha := hashBody(body)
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
		"/v1/chunks/" + strings.ToUpper(hashBody([]byte("x"))),
		"/v1/chunks/" + hashBody([]byte("x")) + "/extra",
	}
	for _, path := range badPaths {
		if rr := request(t, h, http.MethodGet, path, nil, testCacheToken); rr.Code != http.StatusBadRequest {
			t.Fatalf("%s status = %d", path, rr.Code)
		}
	}
	large := bytes.Repeat([]byte("x"), 33)
	if rr := request(t, h, http.MethodPut, "/v1/chunks/"+hashBody(large), large, testCacheToken); rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversize status=%d body=%q", rr.Code, rr.Body.String())
	}
	// Exercise the streaming/HTTP-1.1 path where Content-Length is unknown.
	req := httptest.NewRequest(http.MethodPut, "/v1/chunks/"+hashBody(large), bytes.NewReader(large))
	req.ContentLength = -1
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	req.Header.Set("Content-Type", "application/octet-stream")
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("chunked oversize status=%d body=%q", rr.Code, rr.Body.String())
	}
	body := []byte("wrong-body")
	if rr := request(t, h, http.MethodPut, "/v1/chunks/"+hashBody([]byte("other")), body, testCacheToken); rr.Code != http.StatusUnprocessableEntity {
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
	srv, err := NewServer(ServerConfig{Store: s, BearerToken: testCacheToken, MaxConcurrentPuts: 1})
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
	path := "/v1/chunks/" + hashBody([]byte("missing"))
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
	path := "/v1/chunks/" + hashBody(body)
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

func TestNewServerRejectsUnsafeConfiguration(t *testing.T) {
	s := newTestStore(t, 1024, 64, nil)
	for _, cfg := range []ServerConfig{
		{BearerToken: testCacheToken, MaxConcurrentPuts: 1},
		{Store: s, MaxConcurrentPuts: 1},
		{Store: s, BearerToken: testCacheToken},
	} {
		if _, err := NewServer(cfg); err == nil {
			t.Fatalf("NewServer(%+v) succeeded", cfg)
		}
	}
}
