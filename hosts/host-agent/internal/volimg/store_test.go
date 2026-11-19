package volimg

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// fakeS3 is just enough of S3 for the store: GET (with a Range), HEAD, PUT
// and a self-copy, with a settable Last-Modified per key.
type fakeS3 struct {
	mu     sync.Mutex
	objs   map[string][]byte
	mod    map[string]time.Time
	copies atomic.Int64
	// recipeGets counts GETs of recipe objects, bundleGets of recipe bundles.
	recipeGets atomic.Int64
	bundleGets atomic.Int64
	// stallGets holds this many GETs open without a byte, like a bucket
	// stall, until the client gives up.
	stallGets atomic.Int64
	// stallCopies holds every self-copy open until the client gives up.
	stallCopies atomic.Bool
	// gets: every GET's key, in order.
	gets []string
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)
	if len(parts) < 2 {
		w.WriteHeader(http.StatusOK) // bucket-level probes
		return
	}
	key := parts[1]
	if r.Method == http.MethodGet && strings.Contains(key, "/recipes/") {
		f.recipeGets.Add(1)
	}
	if r.Method == http.MethodGet && strings.Contains(key, "/rbundles/") {
		f.bundleGets.Add(1)
	}
	if r.Method == http.MethodGet && f.stallGets.Add(-1) >= 0 {
		<-r.Context().Done()
		return
	}
	if r.Header.Get("X-Amz-Copy-Source") != "" && f.stallCopies.Load() {
		f.copies.Add(1)
		<-r.Context().Done()
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Method == http.MethodGet {
		f.gets = append(f.gets, key)
	}
	switch r.Method {
	case http.MethodPut:
		if src := r.Header.Get("X-Amz-Copy-Source"); src != "" {
			f.copies.Add(1)
			s, _ := url.PathUnescape(src)
			b, ok := f.objs[strings.SplitN(strings.TrimPrefix(s, "/"), "/", 2)[1]]
			if !ok {
				notFound(w)
				return
			}
			f.objs[key] = b
			f.mod[key] = time.Now()
			w.Header().Set("Content-Type", "application/xml")
			fmt.Fprintf(w, `<CopyObjectResult><LastModified>%s</LastModified><ETag>"x"</ETag></CopyObjectResult>`, time.Now().UTC().Format(time.RFC3339))
			return
		}
		b, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "incomplete PUT body", http.StatusBadRequest)
			return
		}
		if strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			b, err = unchunk(b)
			if err != nil {
				http.Error(w, "incomplete streaming PUT", http.StatusBadRequest)
				return
			}
		}
		f.objs[key] = b
		f.mod[key] = time.Now()
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	case http.MethodHead, http.MethodGet:
		b, ok := f.objs[key]
		if !ok {
			notFound(w)
			return
		}
		w.Header().Set("Last-Modified", f.mod[key].UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"x"`)
		body := b
		status := http.StatusOK
		if rg := r.Header.Get("Range"); rg != "" {
			var a, z int
			fmt.Sscanf(rg, "bytes=%d-%d", &a, &z)
			z = min(z, len(b)-1)
			body = b[a : z+1]
			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", a, z, len(b)))
			status = http.StatusPartialContent
		}
		w.Header().Set("Content-Length", strconv.Itoa(len(body)))
		w.WriteHeader(status)
		if r.Method == http.MethodGet {
			_, _ = w.Write(body)
		}
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

// unchunk strips the aws-chunked framing of a streaming-signed PUT body:
// "<hex size>;chunk-signature=...\r\n<data>\r\n", ending with size 0.
func unchunk(b []byte) ([]byte, error) {
	var out []byte
	for len(b) > 0 {
		i := bytes.Index(b, []byte("\r\n"))
		if i < 0 {
			return nil, io.ErrUnexpectedEOF
		}
		hdr, _, _ := strings.Cut(string(b[:i]), ";")
		n, err := strconv.ParseInt(hdr, 16, 64)
		if err != nil || n < 0 {
			return nil, fmt.Errorf("invalid streaming chunk length %q", hdr)
		}
		if n == 0 {
			return out, nil
		}
		b = b[i+2:]
		if len(b) < 2 || n > int64(len(b)-2) || string(b[n:n+2]) != "\r\n" {
			return nil, io.ErrUnexpectedEOF
		}
		out = append(out, b[:n]...)
		b = b[n+2:]
	}
	return nil, io.ErrUnexpectedEOF
}

func TestFakeS3RejectsIncompleteStreamingPut(t *testing.T) {
	f := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	r := httptest.NewRequest(http.MethodPut, "/bkt/incomplete", strings.NewReader("8;chunk-signature=x\r\nabc"))
	r.Header.Set("X-Amz-Content-Sha256", "STREAMING-AWS4-HMAC-SHA256-PAYLOAD")
	w := httptest.NewRecorder()
	f.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest || len(f.objs) != 0 {
		t.Fatalf("incomplete PUT: status=%d objects=%d", w.Code, len(f.objs))
	}
}

func notFound(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(http.StatusNotFound)
	_, _ = io.WriteString(w, `<Error><Code>NoSuchKey</Code><Message>no</Message></Error>`)
}

func newFakeStore(t *testing.T) (*S3Store, *fakeS3) {
	t.Helper()
	fake := &fakeS3{objs: map[string][]byte{}, mod: map[string]time.Time{}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("k", "secretsecret", ""), Region: "us-east-1",
		BucketLookup: minio.BucketLookupPath})
	if err != nil {
		t.Fatal(err)
	}
	return NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4}), fake
}

// The dedup-vs-sweep rule: a HEAD that finds an old object must not let a
// later Claim skip the refresh that moves its LastModified, or the daily
// sweep quarantines a block a new commit is about to reference.
func TestHasDoesNotVouchForOldObjects(t *testing.T) {
	cases := []struct {
		name      string
		age       time.Duration
		wantCopy  bool
		wantKnown bool
	}{
		{"old object", 30 * 24 * time.Hour, true, false},
		{"fresh object", time.Hour, false, true},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			st, fake := newFakeStore(t)
			raw := bytes.Repeat([]byte{7}, BlockSize)
			sha := Sum(raw)
			key := "vol/" + ObjectKey("org", KindBlocks, sha.String())
			fake.objs[key] = raw
			fake.mod[key] = time.Now().Add(-c.age)
			ctx := context.Background()
			if ok, err := st.Has(ctx, "org", sha.String()); err != nil || !ok {
				t.Fatalf("Has: %v %v", ok, err)
			}
			if got := st.isKnown("org", sha); got != c.wantKnown {
				t.Fatalf("known after Has = %v, want %v", got, c.wantKnown)
			}
			if err := st.Claim(ctx, "org", sha.String()); err != nil {
				t.Fatal(err)
			}
			if got := fake.copies.Load() > 0; got != c.wantCopy {
				t.Fatalf("claim refreshed = %v, want %v", got, c.wantCopy)
			}
		})
	}
}

// A dedup hit on an old block whose refresh copy never answers still stores
// the block: the writer holds its bytes, and a PUT is a claim too. Failing
// instead failed a whole root-volume seed build on one block.
func TestPutStoresTheBlockWhenTheRefreshFails(t *testing.T) {
	st, fake := newFakeStore(t)
	raw := bytes.Repeat([]byte{9}, BlockSize)
	sha := Sum(raw)
	key := "vol/" + ObjectKey("org", KindBlocks, sha.String())
	old := time.Now().Add(-30 * 24 * time.Hour)
	fake.objs[key] = raw
	fake.mod[key] = old
	fake.stallCopies.Store(true)
	got, up, err := st.Put(context.Background(), "org", raw)
	if err != nil {
		t.Fatalf("Put: %v", err)
	}
	if got != sha.String() || !up || fake.copies.Load() == 0 {
		t.Fatalf("Put = %s up=%v copies=%d, want %s re-uploaded after a refresh", got, up, fake.copies.Load(), sha)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if !fake.mod[key].After(old) {
		t.Fatal("block LastModified did not move: the reference is invisible to the sweep")
	}
}

// An upload plan trusts a dedup hit only for a block of the planned length:
// the raw length is read from the stored object, compressed or not.
func TestBlockLen(t *testing.T) {
	st, _ := newFakeStore(t)
	ctx := context.Background()
	cases := []struct {
		name string
		raw  []byte
	}{
		{"compressible full block", bytes.Repeat([]byte("abcd"), BlockSize/4)},
		{"short tail", []byte("a hundred bytes or so, stored under the same namespace as image blocks")},
		{"incompressible block", func() []byte {
			b := make([]byte, BlockSize)
			x := uint32(1)
			for i := range b {
				x = x*1664525 + 1013904223
				b[i] = byte(x >> 24)
			}
			return b
		}()},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sha, _, err := st.Put(ctx, "org", c.raw)
			if err != nil {
				t.Fatal(err)
			}
			n, ok, err := st.BlockLen(ctx, "org", sha)
			if err != nil || !ok || n != int64(len(c.raw)) {
				t.Fatalf("BlockLen = %d %v %v, want %d", n, ok, err, len(c.raw))
			}
		})
	}
	if _, ok, err := st.BlockLen(ctx, "org", Sum([]byte("absent")).String()); ok || err != nil {
		t.Fatalf("absent block: ok=%v err=%v", ok, err)
	}
}

// A GET the bucket holds open is cut and resent, not waited out: every
// request of the first attempt stalls, and the file still arrives in about
// getStallAfter rather than getTimeout.
func TestGetFileResendsAStalledGet(t *testing.T) {
	st, fake := newFakeStore(t)
	ctx := context.Background()
	if err := st.PutFile(ctx, "idx/page", []byte("page")); err != nil {
		t.Fatal(err)
	}
	fake.stallGets.Store(2) // the request and its hedge
	start := time.Now()
	b, err := st.GetFile(ctx, "idx/page")
	if err != nil || string(b) != "page" {
		t.Fatalf("GetFile = %q, %v", b, err)
	}
	if d := time.Since(start); d > getStallAfter(0)+2*time.Second {
		t.Fatalf("stalled GET took %s", d)
	}
}

type ownershipTransport func(*http.Request) (*http.Response, error)

func (f ownershipTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// A losing request can still be inside RoundTrip when the winning hedge
// lets PutFresh return. The caller may then reuse its buffer. This transport
// holds that losing RoundTrip until reuse; it never reads a request after
// that RoundTrip has returned, and closes each request body before returning.
func TestHedgedPutOwnsBodyUntilEveryRequestFinishes(t *testing.T) {
	raw := make([]byte, BlockSize)
	rand.New(rand.NewSource(5301)).Read(raw)
	want := Sum(raw)
	if encoded := Encode(raw); len(encoded) != len(raw) || &encoded[0] != &raw[0] {
		t.Fatal("fixture must exercise incompressible pass-through encoding")
	}
	var requests atomic.Int64
	var roundTrips sync.WaitGroup
	primaryEntered := make(chan struct{})
	releasePrimary := make(chan struct{})
	type bodyResult struct {
		request int64
		sha     SHA
		size    int
		err     error
	}
	results := make(chan bodyResult, 2)
	transport := ownershipTransport(func(r *http.Request) (*http.Response, error) {
		roundTrips.Add(1)
		defer roundTrips.Done()
		if r.Method != http.MethodPut {
			return nil, fmt.Errorf("unexpected %s", r.Method)
		}
		n := requests.Add(1)
		if n == 1 {
			close(primaryEntered)
			<-releasePrimary
		}
		body, err := io.ReadAll(r.Body)
		r.Body.Close()
		if err == nil && strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			body, err = unchunk(body)
		}
		if err == nil {
			body, err = Decode(body)
		}
		results <- bodyResult{request: n, sha: Sum(body), size: len(body), err: err}
		return &http.Response{StatusCode: 200, Status: "200 OK", Header: http.Header{"Etag": []string{`"fixture"`}}, Body: io.NopCloser(bytes.NewReader(nil)), ContentLength: 0, Request: r}, nil
	})
	mc, err := minio.New("owned-fixture.invalid", &minio.Options{Creds: credentials.NewStaticV4("fixture", "fixture-only", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath, Transport: transport})
	if err != nil {
		t.Fatal(err)
	}
	st := NewS3Store(S3Config{Client: mc, Bucket: "fixture", Root: "vol", Parallelism: 32, BlockCache: -1})
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() {
		sha, up, err := st.PutFresh(ctx, "org", raw)
		if err == nil && (sha != want.String() || !up) {
			err = fmt.Errorf("PutFresh result %s %v", sha, up)
		}
		done <- err
	}()
	select {
	case <-primaryEntered:
	case <-ctx.Done():
		close(releasePrimary)
		t.Fatal("primary did not enter")
	}
	select {
	case err := <-done:
		if err != nil {
			close(releasePrimary)
			t.Fatal(err)
		}
	case <-ctx.Done():
		close(releasePrimary)
		t.Fatal("hedge did not finish")
	}
	// The public synchronous call has returned, so its caller owns raw again.
	for i := range raw {
		raw[i] ^= 0x5a
	}
	mutated := Sum(raw)
	close(releasePrimary)
	for i := 0; i < 2; i++ {
		select {
		case result := <-results:
			t.Logf("request=%d size=%d expected_sha=%s actual_sha=%s reused_sha=%s error=%v", result.request, result.size, want.String(), result.sha.String(), mutated.String(), result.err)
			if result.err != nil || result.size != BlockSize || result.sha != want {
				t.Errorf("request %d consumed caller bytes after PutFresh returned: got %s want %s", result.request, result.sha.String(), want.String())
			}
		case <-time.After(time.Second):
			t.Fatal("held request did not complete")
		}
	}
	roundTrips.Wait()
}

// The HTTP transport can time out awaiting headers while the final GET round
// still has a budget. Such a timeout must not prematurely end that round.
func TestFinalGetRoundRetriesHeaderTimeout(t *testing.T) {
	for _, mode := range []string{"recover", "exhaust", "cancel", "round", "missing", "partial", "hedge", "range"} {
		t.Run(mode, func(t *testing.T) {
			raw := bytes.Repeat([]byte{42}, BlockSize)
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := requests.Add(1)
				if mode == "missing" {
					notFound(w)
					return
				}
				if mode == "exhaust" || mode == "cancel" || mode == "round" || ((mode == "recover" || mode == "hedge" || mode == "range") && n == 1) {
					<-r.Context().Done()
					return
				}
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.Header().Set("ETag", `"fixture"`)
				if mode == "range" {
					w.Header().Set("Content-Length", "16")
					w.Header().Set("Content-Range", "bytes 10-25/1048576")
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(raw[10:26])
					return
				}
				w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
				if mode == "partial" {
					_, _ = w.Write(raw[:5])
					return
				}
				_, _ = w.Write(raw)
			}))
			defer server.Close()
			u, _ := url.Parse(server.URL)
			tr := http.DefaultTransport.(*http.Transport).Clone()
			defer tr.CloseIdleConnections()
			tr.ResponseHeaderTimeout = 30 * time.Millisecond
			if mode == "hedge" {
				tr.ResponseHeaderTimeout = 500 * time.Millisecond
			}
			mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("fixture", "fixture-only", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath, Transport: tr})
			if err != nil {
				t.Fatal(err)
			}
			st := NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
			// This test exercises a single worker's cap deterministically.
			if mode != "hedge" {
				st.hedges.Store(int64(maxHedges(st.sem.size)))
			}
			timeout := time.Second
			caller := context.Background()
			cancel := func() {}
			if mode == "cancel" {
				caller, cancel = context.WithTimeout(caller, 55*time.Millisecond)
			}
			defer cancel()
			if mode == "round" {
				timeout = 90 * time.Millisecond
			}
			start := time.Now()
			off, length := int64(0), int64(-1)
			want := raw
			if mode == "range" {
				off, length, want = 10, 16, raw[10:26]
			}
			got, err := st.getHedgedRange(caller, "vol/org/blocks/key", timeout, BlockSize+1, false, off, length)
			count := requests.Load()
			switch mode {
			case "recover", "hedge", "range":
				if err != nil || !bytes.Equal(got, want) || count != 2 {
					t.Fatalf("recovery: len=%d err=%v requests=%d", len(got), err, count)
				}
			case "exhaust":
				if err == nil || len(got) != 0 || count != 5 {
					t.Fatalf("cap: len=%d err=%v requests=%d", len(got), err, count)
				}
			case "cancel", "round":
				if !errors.Is(err, context.DeadlineExceeded) || len(got) != 0 || count > 2 || time.Since(start) > 500*time.Millisecond {
					t.Fatalf("deadline: len=%d err=%v requests=%d elapsed=%s", len(got), err, count, time.Since(start))
				}
			case "missing":
				if !errors.Is(err, ErrNotFound) || count != 1 {
					t.Fatalf("missing: err=%v requests=%d", err, count)
				}
			case "partial":
				if err == nil || len(got) != 0 || count != 1 {
					t.Fatalf("partial: len=%d err=%v requests=%d", len(got), err, count)
				}
			}
			// The losing hedge exits asynchronously after the winner cancels it.
			deadline := time.Now().Add(time.Second)
			for {
				st.sem.mu.Lock()
				inflight := st.sem.inflight
				st.sem.mu.Unlock()
				if inflight == 0 {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("leaked %d request slots", inflight)
				}
				time.Sleep(time.Millisecond)
			}
			if mode == "hedge" && st.hedges.Load() != 0 {
				t.Fatalf("leaked hedge: %d", st.hedges.Load())
			}
		})
	}
}

// Verify the actual block-read path keeps checksum enforcement after the
// final round recovers from a response-header timeout.
func TestGetVerifiedAfterHeaderTimeout(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		t.Run(strconv.FormatBool(corrupt), func(t *testing.T) {
			raw := bytes.Repeat([]byte{42}, BlockSize)
			wrong := bytes.Repeat([]byte{43}, BlockSize)
			var requests atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				n := requests.Add(1)
				if n <= 3 {
					<-r.Context().Done()
					return
				}
				w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
				w.Header().Set("ETag", `"fixture"`)
				w.Header().Set("Content-Length", strconv.Itoa(len(raw)))
				if corrupt {
					_, _ = w.Write(wrong)
					return
				}
				_, _ = w.Write(raw)
			}))
			defer server.Close()
			u, _ := url.Parse(server.URL)
			tr := http.DefaultTransport.(*http.Transport).Clone()
			defer tr.CloseIdleConnections()
			tr.ResponseHeaderTimeout = 30 * time.Millisecond
			mc, err := minio.New(u.Host, &minio.Options{Creds: credentials.NewStaticV4("fixture", "fixture-only", ""), Region: "us-east-1", BucketLookup: minio.BucketLookupPath, Transport: tr})
			if err != nil {
				t.Fatal(err)
			}
			st := NewS3Store(S3Config{Client: mc, Bucket: "bkt", Root: "vol", Parallelism: 4})
			st.hedges.Store(int64(maxHedges(st.sem.size)))
			ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
			defer cancel()
			got, err := st.getVerified(ctx, "vol/org/blocks/key", Sum(raw))
			if corrupt {
				if err == nil || len(got) != 0 {
					t.Fatalf("corrupt object accepted: len=%d err=%v", len(got), err)
				}
			} else if err != nil || !bytes.Equal(got, raw) {
				t.Fatalf("verified read failed: len=%d err=%v", len(got), err)
			}
			if requests.Load() != 4 {
				t.Fatalf("requests=%d want 4", requests.Load())
			}
		})
	}
}
