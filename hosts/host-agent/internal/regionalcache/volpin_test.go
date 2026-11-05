package regionalcache

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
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

// Pins are held per holder: one holder's unpin leaves another's, the
// legacy holder (no holder named) is one more, and the object stays pinned
// while any pin has not run out.
func TestStorePinsAreHeldPerHolder(t *testing.T) {
	now := time.Unix(1000, 0)
	s := newTestStore(t, 100, 40, func() time.Time { return now })
	sha := storeTestSHA([]byte("x"))
	for _, h := range []string{"host_a", "host_b", ""} {
		if err := s.PinAs(sha, h, now.Add(time.Hour)); err != nil {
			t.Fatal(err)
		}
	}
	s.UnpinAs(sha, "host_b")
	s.Unpin(sha) // the legacy holder's
	if !s.Pinned(sha) {
		t.Fatal("host_a's pin went with the others'")
	}
	s.UnpinAs(sha, "host_a")
	if s.Pinned(sha) {
		t.Fatal("pinned with no holder left")
	}
	// One holder's pin running out leaves the other's.
	_ = s.PinAs(sha, "host_a", now.Add(time.Minute))
	_ = s.PinAs(sha, "host_b", now.Add(time.Hour))
	now = now.Add(2 * time.Minute)
	if !s.Pinned(sha) {
		t.Fatal("host_b's pin ran out with host_a's")
	}
	now = now.Add(time.Hour)
	if s.Pinned(sha) {
		t.Fatal("pinned past every holder's time")
	}
}

// Over HTTP: a pinned PUT and an unpin carry their holder and are answered
// with the node's pin capabilities; POST /v1/pins/<sha> extends a holder's
// pin of an object the node has, and is a 404 for one it has not.
func TestServerHolderPinsAndExtend(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	h := srv.Handler()
	body := []byte("a fast-acked volume frame")
	sha := storeTestSHA(body)
	do := func(method, path, holder string, until time.Time, body []byte) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, bytes.NewReader(body))
		req.RemoteAddr = "127.0.0.1:1"
		req.Header.Set("Authorization", "Bearer "+testCacheToken)
		req.Header.Set(cacheClassHeader, VolCacheClass)
		if body != nil {
			req.Header.Set("Content-Type", "application/octet-stream")
		}
		if !until.IsZero() {
			req.Header.Set(PinUntilHeader, strconv.FormatInt(until.Unix(), 10))
		}
		if holder != "" {
			req.Header.Set(PinHolderHeader, holder)
		}
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}
	hour := time.Now().Add(time.Hour)
	for _, holder := range []string{"host_a", "host_b"} {
		rr := do(http.MethodPut, "/v1/chunks/"+sha, holder, hour, body)
		if rr.Code != http.StatusCreated && rr.Code != http.StatusNoContent && rr.Code != http.StatusAccepted {
			t.Fatalf("pinned put as %s: %d", holder, rr.Code)
		}
		if rr.Header().Get(PinCapsHeader) != PinCaps {
			t.Fatalf("pinned put answered caps %q", rr.Header().Get(PinCapsHeader))
		}
	}
	if rr := do(http.MethodDelete, "/v1/pins/"+sha, "host_b", time.Time{}, nil); rr.Code != http.StatusNoContent || rr.Header().Get(PinCapsHeader) != PinCaps {
		t.Fatalf("unpin: %d caps %q", rr.Code, rr.Header().Get(PinCapsHeader))
	}
	if rr := do(http.MethodDelete, "/v1/pins/"+sha, "", time.Time{}, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("legacy unpin: %d", rr.Code)
	}
	if !st.Pinned(sha) {
		t.Fatal("host_b's or a legacy unpin released host_a's pin")
	}
	// Extend: host_b pins again without a write.
	if rr := do(http.MethodPost, "/v1/pins/"+sha, "host_b", hour, nil); rr.Code != http.StatusNoContent {
		t.Fatalf("extend: %d", rr.Code)
	}
	do(http.MethodDelete, "/v1/pins/"+sha, "host_a", time.Time{}, nil)
	if !st.Pinned(sha) {
		t.Fatal("host_b's extended pin is not held")
	}
	do(http.MethodDelete, "/v1/pins/"+sha, "host_b", time.Time{}, nil)
	if st.Pinned(sha) {
		t.Fatal("still pinned")
	}
	absent := storeTestSHA([]byte("never written"))
	if rr := do(http.MethodPost, "/v1/pins/"+absent, "host_b", hour, nil); rr.Code != http.StatusNotFound {
		t.Fatalf("extend of an absent object: %d", rr.Code)
	}
	if st.Pinned(absent) {
		t.Fatal("an absent object was pinned by an extend")
	}
	if rr := do(http.MethodPost, "/v1/pins/"+sha, "host_b", time.Time{}, nil); rr.Code != http.StatusBadRequest {
		t.Fatalf("extend without a time: %d", rr.Code)
	}
}

// The client names its host as the pin holder, learns the node's pin
// capabilities from its answers, and extends only on a node that has said
// it can. A node that does not answer with them is a legacy node.
func TestClientPinCapsAndExtend(t *testing.T) {
	st, srv := newTestHTTPServer(t, 256)
	var legacy atomic.Bool
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if legacy.Load() {
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, r)
			for k, v := range rec.Header() {
				if k != PinCapsHeader {
					w.Header()[k] = v
				}
			}
			w.WriteHeader(rec.Code)
			_, _ = w.Write(rec.Body.Bytes())
			return
		}
		srv.Handler().ServeHTTP(w, r)
	}))
	defer ts.Close()
	c := newTestClient(t, Config{Endpoints: []Endpoint{{URL: ts.URL}}, BearerToken: testCacheToken, HostID: "host_a", Class: VolCacheClass})
	body := []byte("a fast-acked volume frame")
	sha := storeTestSHA(body)
	ctx := context.Background()
	if h, e := c.PinCapsFor(sha); h || e {
		t.Fatal("capabilities before the node said any")
	}
	if !errors.Is(c.ExtendPin(ctx, sha, time.Now().Add(time.Hour)), ErrUnsupported) {
		t.Fatal("extended before the node said it can")
	}
	if _, err := c.PutPinned(ctx, sha, body, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if h, e := c.PinCapsFor(sha); !h || !e {
		t.Fatalf("caps after a pinned put: holder %v extend %v", h, e)
	}
	if err := st.PinAs(sha, "host_b", time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := c.ExtendPin(ctx, sha, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if err := c.Unpin(ctx, sha); err != nil {
		t.Fatal(err)
	}
	if !st.Pinned(sha) {
		t.Fatal("host_a's unpin released host_b's pin")
	}
	st.UnpinAs(sha, "host_b")
	if st.Pinned(sha) {
		t.Fatal("pinned after both holders let go")
	}
	if !errors.Is(c.ExtendPin(ctx, storeTestSHA([]byte("gone")), time.Now().Add(time.Hour)), ErrMiss) {
		t.Fatal("extend of an object the node lost is not a miss")
	}
	legacy.Store(true)
	if _, err := c.PutPinned(ctx, sha, body, time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if h, e := c.PinCapsFor(sha); h || e {
		t.Fatal("a legacy node's answer kept the capabilities")
	}
}
