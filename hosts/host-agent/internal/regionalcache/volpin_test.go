package regionalcache

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

// A fast-acked volume block may exist only here and on its writer's disk
// until its S3 copy lands: eviction must pass over it while it is pinned,
// and take it again once it is unpinned or the pin runs out.
func TestStoreEvictionSkipsPinned(t *testing.T) {
	now := time.Unix(1000, 0)
	s := newTestStore(t, 100, 40, func() time.Time { return now })
	a := bytes.Repeat([]byte("a"), 30)
	b := bytes.Repeat([]byte("b"), 30)
	c := bytes.Repeat([]byte("c"), 30)
	put := func(body []byte) {
		t.Helper()
		if _, _, err := s.Put(context.Background(), storeTestSHA(body), bytes.NewReader(body)); err != nil {
			t.Fatal(err)
		}
		now = now.Add(time.Second)
	}
	if err := s.Pin(storeTestSHA(a), now.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	put(a) // the oldest, and pinned
	put(b)
	put(c) // over the high watermark: one must go, and it is not a
	if _, _, err := s.Open(storeTestSHA(a)); err != nil {
		t.Fatalf("pinned entry evicted: %v", err)
	}
	if _, _, err := s.Open(storeTestSHA(b)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unpinned oldest entry: %v, want evicted", err)
	}

	// An expired pin no longer holds.
	now = now.Add(3 * time.Hour) // past MaxPinFor as well
	if s.Pinned(storeTestSHA(a)) {
		t.Fatal("pin outlived its time")
	}
	s.Unpin(storeTestSHA(a))
	put(b)
	put(bytes.Repeat([]byte("d"), 30))
	if _, _, err := s.Open(storeTestSHA(a)); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unpinned entry kept: %v", err)
	}

	// A pin is capped at MaxPinFor.
	if err := s.Pin(storeTestSHA(c), now.Add(100*time.Hour)); err != nil {
		t.Fatal(err)
	}
	now = now.Add(MaxPinFor + time.Second)
	if s.Pinned(storeTestSHA(c)) {
		t.Fatal("a pin was held past MaxPinFor")
	}
}

// A volume PUT carrying a pin time pins the object; DELETE /v1/pins/<sha>
// releases it. Only volume-class requests may pin.
func TestServerPinHeaderAndUnpin(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	body := []byte("a fast-acked volume frame")
	sha := storeTestSHA(body)
	put := func(class string) int {
		req := httptest.NewRequest(http.MethodPut, "/v1/chunks/"+sha, bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:1"
		req.Header.Set("Authorization", "Bearer "+testCacheToken)
		req.Header.Set("Content-Type", "application/octet-stream")
		req.Header.Set(PinUntilHeader, strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10))
		if class != "" {
			req.Header.Set(cacheClassHeader, class)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr.Code
	}
	if code := put(""); code != http.StatusBadRequest {
		t.Fatalf("template-class pin: %d", code)
	}
	if code := put(VolCacheClass); code != http.StatusCreated {
		t.Fatalf("volume pin put: %d", code)
	}
	if !st.Pinned(sha) {
		t.Fatal("not pinned after the PUT")
	}
	req := httptest.NewRequest(http.MethodDelete, "/v1/pins/"+sha, nil)
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set("Authorization", "Bearer "+testCacheToken)
	req.Header.Set(cacheClassHeader, VolCacheClass)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusNoContent || st.Pinned(sha) {
		t.Fatalf("unpin: %d pinned=%v", rr.Code, st.Pinned(sha))
	}
	req = httptest.NewRequest(http.MethodDelete, "/v1/pins/"+sha, nil)
	req.RemoteAddr = "127.0.0.1:1"
	req.Header.Set(cacheClassHeader, VolCacheClass)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated unpin: %d", rr.Code)
	}
}
