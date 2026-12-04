package volimg

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"

	pts3 "github.com/kortix-ai/platinum/hosts/host-agent/internal/s3"
)

// throttlingS3 sits in front of fakeS3 and answers PUTs and GETs with 503
// SlowDown or holds them open, counting every request that reaches it.
type throttlingS3 struct {
	inner      *fakeS3
	puts, gets atomic.Int64
	heads      atomic.Int64 // HEADs answered during an outage
	// slowDownPuts / slowDownGets: how many more of each get a 503; <0 is all.
	slowDownPuts, slowDownGets atomic.Int64
	stallPuts                  atomic.Bool
	// hangPuts: how many more PUTs are held open until the client gives
	// up (a request the bucket never answers); <0 is all.
	hangPuts atomic.Int64
	// outageUntil: unix nanos before which every GET, HEAD and PUT gets a
	// 500 InternalError, a bucket briefly down rather than throttling.
	outageUntil atomic.Int64
}

func (f *throttlingS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Only signed requests are the store's. A PTXP box's port forwarder probes
	// every new localhost listener with an unsigned HEAD and GET / (User-Agent
	// ptxp-link-probe), and counting that GET failed the 14-request bound below
	// with 15 on every such box.
	if r.Header.Get("Authorization") == "" && r.URL.Query().Get("X-Amz-Signature") == "" {
		http.NotFound(w, r)
		return
	}
	slowDown := func(n *atomic.Int64) bool {
		v := n.Load()
		return v < 0 || (v > 0 && n.Add(-1) >= 0)
	}
	if time.Now().UnixNano() < f.outageUntil.Load() {
		switch r.Method {
		case http.MethodPut:
			f.puts.Add(1)
		case http.MethodGet:
			f.gets.Add(1)
		case http.MethodHead:
			f.heads.Add(1)
		}
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `<Error><Code>InternalError</Code><Message>We encountered an internal error.</Message></Error>`)
		return
	}
	switch r.Method {
	case http.MethodPut:
		f.puts.Add(1)
		if f.stallPuts.Load() || slowDown(&f.hangPuts) {
			_, _ = io.Copy(io.Discard, r.Body)
			<-r.Context().Done()
			return
		}
		if slowDown(&f.slowDownPuts) {
			writeSlowDown(w)
			return
		}
	case http.MethodGet:
		f.gets.Add(1)
		if slowDown(&f.slowDownGets) {
			writeSlowDown(w)
			return
		}
	}
	f.inner.ServeHTTP(w, r)
}

func writeSlowDown(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = io.WriteString(w, `<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>`)
}

func newThrottlingStore(t *testing.T) (*S3Store, *throttlingS3) {
	t.Helper()
	f := &throttlingS3{inner: &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}}
	srv := httptest.NewServer(f)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1",
		BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	return NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 8}), f
}

// The client sends a request at most twice; the store's rounds own the
// retry policy.
func TestClientRetriesAtMostOnce(t *testing.T) {
	if minio.MaxRetry != pts3.ClientAttempts || pts3.ClientAttempts > 3 {
		t.Fatalf("minio.MaxRetry = %d, want %d", minio.MaxRetry, pts3.ClientAttempts)
	}
}

// A bucket answering 503 SlowDown to every PUT: one small PUT is its
// ServerRounds rounds of at most two sends, not the 50-90 requests the
// client's ten sends inside each round and each hedge made. Only the first
// round can hedge (its twins may start before its first 503 comes back).
func TestPutUnderSlowDownBoundsRequests(t *testing.T) {
	st, f := newThrottlingStore(t)
	f.slowDownPuts.Store(-1)
	start := time.Now()
	err := st.PutFile(context.Background(), "idx/page", []byte("small page"))
	if err == nil || !pts3.Throttled(err) {
		t.Fatalf("PutFile = %v, want a SlowDown", err)
	}
	if n, max := f.puts.Load(), int64((2+pts3.ServerRounds)*pts3.ClientAttempts); n > max {
		t.Fatalf("one PUT sent %d requests, want at most %d", n, max)
	}
	// The rounds back off: 1-2 s, then 2-4 s.
	if d := time.Since(start); d < 9*time.Second {
		t.Fatalf("throttled PUT gave up after %s; its rounds did not back off", d)
	}
	if st.startHedge() {
		st.endHedge()
		t.Fatal("a hedge started right after a SlowDown")
	}
}

// A SlowDown that clears: the PUT lands, still without hedges.
func TestPutRecoversAfterSlowDown(t *testing.T) {
	st, f := newThrottlingStore(t)
	f.slowDownPuts.Store(3)
	if err := st.PutFile(context.Background(), "idx/page", []byte("small page")); err != nil {
		t.Fatal(err)
	}
	if n := f.puts.Load(); n > 6 {
		t.Fatalf("PUT requests = %d, want at most 6 (three 503s, then the PUT)", n)
	}
	b, err := st.GetFile(context.Background(), "idx/page")
	if err != nil || string(b) != "small page" {
		t.Fatalf("GetFile = %q, %v", b, err)
	}
}

// Hedging comes back once the bucket has been quiet for throttleQuiet.
func TestHedgingResumesAfterQuiet(t *testing.T) {
	st, _ := newThrottlingStore(t)
	st.noteThrottle(minio.ErrorResponse{StatusCode: http.StatusServiceUnavailable, Code: "SlowDown"})
	if st.startHedge() {
		t.Fatal("hedge started during the quiet period")
	}
	st.quietUntil.Store(time.Now().Add(-time.Millisecond).UnixNano())
	if !st.startHedge() {
		t.Fatal("hedge refused after the quiet period")
	}
	st.endHedge()
	st.noteThrottle(errors.New("connection reset"))
	if !st.startHedge() {
		t.Fatal("a non-throttle error stopped hedging")
	}
	st.endHedge()
}

// A stalled PUT is cut, hedged and sent again, and the request count stays
// bounded by rounds times (request + two hedges): a cut request is never
// resent by the client.
func TestStalledPutBoundsRequests(t *testing.T) {
	st, f := newThrottlingStore(t)
	f.stallPuts.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 3*putStallAfter(10)+3*time.Second)
	defer cancel()
	err := st.PutFile(ctx, "idx/page", []byte("small page"))
	if err == nil {
		t.Fatal("a PUT into a stalled bucket succeeded")
	}
	if n := f.puts.Load(); n > 4*3 {
		t.Fatalf("stalled PUT sent %d requests, want at most 12", n)
	}
}

// GETs under SlowDown: ServerRounds rounds of at most two sends; only the
// first can carry a hedge.
func TestGetUnderSlowDownBoundsRequests(t *testing.T) {
	st, f := newThrottlingStore(t)
	if err := st.PutFile(context.Background(), "idx/page", []byte("page")); err != nil {
		t.Fatal(err)
	}
	f.slowDownGets.Store(-1)
	_, err := st.GetFile(context.Background(), "idx/page")
	if err == nil {
		t.Fatal("GetFile succeeded through a SlowDown")
	}
	if n, max := f.gets.Load(), int64((pts3.ServerRounds+1)*pts3.ClientAttempts); n > max {
		t.Fatalf("one GET sent %d requests, want at most %d", n, max)
	}
}
