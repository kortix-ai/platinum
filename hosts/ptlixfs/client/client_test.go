package client

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func newTestClient(t *testing.T, h http.Handler) *Client {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	c, err := New(Config{
		BaseURL: srv.URL, Token: "tok", OrgID: "o", VolumeID: "v",
		MaxAttempts: 3, BaseBackoff: time.Millisecond, MaxBackoff: 2 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func TestNewValidation(t *testing.T) {
	if _, err := New(Config{OrgID: "o", VolumeID: "v", BaseURL: "ftp://x"}); err == nil {
		t.Error("a non-http scheme must be refused")
	}
	if _, err := New(Config{VolumeID: "v"}); err == nil {
		t.Error("a missing org must be refused")
	}
	if _, err := New(Config{OrgID: "o"}); err == nil {
		t.Error("a missing volume must be refused")
	}
	c, err := New(Config{OrgID: "o", VolumeID: "v"})
	if err != nil {
		t.Fatal(err)
	}
	if c.base.String() != DefaultDaemonURL {
		t.Errorf("default daemon url = %q", c.base)
	}
}

func TestPathScopingAndAuthHeader(t *testing.T) {
	var gotPath, gotAuth string
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotAuth = r.URL.Path, r.Header.Get("authorization")
		w.Write([]byte(`{}`))
	}))
	if _, err := c.Volume(context.Background()); err != nil {
		t.Fatal(err)
	}
	if want := "/lixvol/v1/orgs/o/volumes/v"; gotPath != want {
		t.Errorf("path = %q, want %q", gotPath, want)
	}
	if gotAuth != "Bearer tok" {
		t.Errorf("auth header = %q", gotAuth)
	}
}

func TestUnsupportedOperationMapsToSentinel(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusConflict)
		w.Write([]byte(`{"error":"nope","code":"lix_unsupported_operation",` +
			`"operation":"append","reason":"lix_file.content is whole bytes; there is no append"}`))
	}))
	_, err := c.Put(context.Background(), "/a", []byte("x"))
	if !errors.Is(err, ErrUnsupported) {
		t.Fatalf("err = %v, want ErrUnsupported", err)
	}
	var ae *APIError
	if !errors.As(err, &ae) {
		t.Fatal("want an *APIError")
	}
	if ae.Operation != "append" || !strings.Contains(ae.Reason, "whole bytes") {
		t.Errorf("the verbatim Lix reason must survive: %+v", ae)
	}
	if strings.Contains(err.Error(), "tok") {
		t.Error("the bearer token leaked into the error string")
	}
}

func TestUnsupportedIsNotRetried(t *testing.T) {
	var calls int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.WriteHeader(http.StatusConflict)
		w.Write([]byte(`{"code":"lix_unsupported_operation"}`))
	}))
	_, _ = c.Stat(context.Background(), "/a")
	if n := atomic.LoadInt32(&calls); n != 1 {
		t.Errorf("calls = %d; a permanent refusal must not be retried", n)
	}
}

func TestStatusMapping(t *testing.T) {
	cases := []struct {
		status int
		body   string
		want   error
	}{
		{http.StatusNotFound, `{}`, ErrNotFound},
		{http.StatusConflict, `{}`, ErrExists},
		{http.StatusConflict, `{"code":"lix_not_empty"}`, ErrNotEmpty},
		{http.StatusInsufficientStorage, `{}`, ErrQuota},
		{http.StatusUnauthorized, `{}`, ErrUnauthorized},
		{http.StatusForbidden, `{}`, ErrUnauthorized},
		{http.StatusConflict, `{"code":"lix_no_remote_configured"}`, ErrNoRemote},
		{http.StatusGatewayTimeout, `{"code":"lix_durability_unproven"}`, ErrDurabilityUnproven},
	}
	for _, tc := range cases {
		tc := tc
		c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(tc.status)
			w.Write([]byte(tc.body))
		}))
		_, err := c.Stat(context.Background(), "/a")
		if !errors.Is(err, tc.want) {
			t.Errorf("status %d body %s: err = %v, want %v", tc.status, tc.body, err, tc.want)
		}
	}
}

func TestRetriesOn5xxThenSucceeds(t *testing.T) {
	var calls int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if atomic.AddInt32(&calls, 1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte(`{"path":"/a","type":"file","sizeBytes":7,"etag":"e"}`))
	}))
	st, err := c.Stat(context.Background(), "/a")
	if err != nil {
		t.Fatalf("err = %v after %d calls", err, calls)
	}
	if st.SizeBytes != 7 || st.ETag != "e" {
		t.Errorf("stat = %+v", st)
	}
	if calls != 3 {
		t.Errorf("calls = %d, want 3", calls)
	}
}

func TestGivesUpAfterMaxAttempts(t *testing.T) {
	var calls int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	if _, err := c.Stat(context.Background(), "/a"); err == nil {
		t.Fatal("want an error")
	}
	if calls != 3 {
		t.Errorf("calls = %d, want MaxAttempts=3", calls)
	}
}

func TestFourxxIsNotRetried(t *testing.T) {
	var calls int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.WriteHeader(http.StatusNotFound)
	}))
	_, _ = c.Stat(context.Background(), "/a")
	if calls != 1 {
		t.Errorf("calls = %d, want 1", calls)
	}
}

// TestMoveRetryAfterLostResponse covers the one non-idempotent operation: if
// the move committed but the response was lost, the retry sees a missing
// source. Reporting ENOENT there would break `mv` on a flaky link.
func TestMoveRetryAfterLostResponse(t *testing.T) {
	var moves int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/files/move"):
			n := atomic.AddInt32(&moves, 1)
			if n == 1 {
				w.WriteHeader(http.StatusServiceUnavailable) // response "lost"
				return
			}
			w.WriteHeader(http.StatusNotFound) // source is already gone
			w.Write([]byte(`{"code":"lix_not_found"}`))
		case strings.HasSuffix(r.URL.Path, "/files/stat"):
			w.Write([]byte(`{"path":"/b","type":"file"}`)) // destination is there
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	if err := c.Move(context.Background(), "/a", "/b"); err != nil {
		t.Fatalf("a retried move whose destination exists must succeed, got %v", err)
	}
}

func TestMoveNotFoundWithoutRetryStillFails(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
		w.Write([]byte(`{"code":"lix_not_found"}`))
	}))
	if err := c.Move(context.Background(), "/a", "/b"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("err = %v, want ErrNotFound (no retry happened, so no ambiguity)", err)
	}
}

func TestListDerivesNameFromPath(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"path":"/d","entries":[{"path":"/d/x.txt","type":"file"}],"nextCursor":""}`))
	}))
	res, err := c.List(context.Background(), "/d", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(res.Entries) != 1 || res.Entries[0].Name != "x.txt" {
		t.Errorf("entries = %+v", res.Entries)
	}
}

func TestListAllPages(t *testing.T) {
	var seen []string
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := r.URL.Query().Get("cursor")
		seen = append(seen, cur)
		switch cur {
		case "":
			w.Write([]byte(`{"entries":[{"name":"a"}],"nextCursor":"1"}`))
		case "1":
			w.Write([]byte(`{"entries":[{"name":"b"}],"nextCursor":"2"}`))
		default:
			w.Write([]byte(`{"entries":[{"name":"c"}],"nextCursor":""}`))
		}
	}))
	all, err := c.ListAll(context.Background(), "/d", 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 3 || all[0].Name != "a" || all[2].Name != "c" {
		t.Errorf("all = %+v", all)
	}
	if len(seen) != 3 {
		t.Errorf("pages fetched = %d", len(seen))
	}
}

func TestGetReturnsEtag(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("etag", `"abc123"`)
		w.Write([]byte("payload"))
	}))
	b, etag, err := c.Get(context.Background(), "/a")
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "payload" || etag != "abc123" {
		t.Errorf("body=%q etag=%q (quotes must be stripped)", b, etag)
	}
}

func TestBarrierUnprovenIsAnError(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusGatewayTimeout)
		w.Write([]byte(`{"proven":false,"commitId":"c1","code":"lix_durability_unproven"}`))
	}))
	if _, err := c.Barrier(context.Background(), "c1", time.Second); !errors.Is(err, ErrDurabilityUnproven) {
		t.Fatalf("err = %v, want ErrDurabilityUnproven", err)
	}
}

func TestBarrierProvenFalseWithTwoHundredIsStillAnError(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"proven":false,"commitId":"c1"}`))
	}))
	if _, err := c.Barrier(context.Background(), "c1", time.Second); !errors.Is(err, ErrDurabilityUnproven) {
		t.Fatalf("a 2xx carrying proven:false must not be reported as success; got %v", err)
	}
}

func TestContextCancellationIsNotRetried(t *testing.T) {
	var calls int32
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		time.Sleep(50 * time.Millisecond)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, err := c.Stat(ctx, "/a"); err == nil {
		t.Fatal("want an error")
	}
	if n := atomic.LoadInt32(&calls); n != 1 {
		t.Errorf("calls = %d; a cancelled context must stop the retry loop", n)
	}
}

func TestErrorStringNeverCarriesTheToken(t *testing.T) {
	c := newTestClient(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte(`{"error":"boom"}`))
	}))
	_, err := c.Stat(context.Background(), "/a")
	if err == nil {
		t.Fatal("want an error")
	}
	if strings.Contains(err.Error(), "tok") || strings.Contains(err.Error(), "Bearer") {
		t.Errorf("credential material in the error: %v", err)
	}
}
