package volimg

import (
	"bytes"
	"context"
	"fmt"
	"io"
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
	// stallGets holds this many GETs open without a byte, like a bucket
	// stall, until the client gives up.
	stallGets atomic.Int64
	// stallCopies holds every self-copy open until the client gives up.
	stallCopies atomic.Bool
}

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.SplitN(strings.TrimPrefix(r.URL.Path, "/"), "/", 2)
	if len(parts) < 2 {
		w.WriteHeader(http.StatusOK) // bucket-level probes
		return
	}
	key := parts[1]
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
		b, _ := io.ReadAll(r.Body)
		if strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
			b = unchunk(b)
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
func unchunk(b []byte) []byte {
	var out []byte
	for len(b) > 0 {
		i := bytes.Index(b, []byte("\r\n"))
		if i < 0 {
			break
		}
		hdr, _, _ := strings.Cut(string(b[:i]), ";")
		n, err := strconv.ParseInt(hdr, 16, 64)
		if err != nil || n == 0 {
			break
		}
		b = b[i+2:]
		out = append(out, b[:n]...)
		b = b[n+2:]
	}
	return out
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
