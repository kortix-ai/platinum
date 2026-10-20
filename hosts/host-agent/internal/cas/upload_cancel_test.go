package cas

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// A stop that supersedes an in-flight stop-snapshot upload cancels it and then
// WAITS for it to return (pause.go acquireSnapUploadLockForStop): the next stop
// cannot snapshot until the previous upload has let go of the sandbox's staging
// clone. On Dev 2026-10-17 that wait was 3.05 s and 2.38 s on a box's 2nd and 3rd
// stop (host journal: "previous stop's snapshot upload is still in flight —
// cancelled" at 15:06:22.070, "snap→S3 abandoned" at 15:06:25.092), turning a
// 2.7 s stop into 9 s. Cancellation has to be prompt: the upload's work after
// cancel is worthless by construction, so the time it takes to unwind is pure
// user-visible stop latency.

type slowS3 struct {
	delay    time.Duration
	exists   bool // HEAD answers 200 (dedup hit) instead of 404
	requests atomic.Int64
}

func (s *slowS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.requests.Add(1)
	select {
	case <-time.After(s.delay):
	case <-r.Context().Done(): // the client aborted (ctx cancelled): a real endpoint drops the request too
		return
	}
	switch r.Method {
	case http.MethodHead:
		if !s.exists {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
		w.Header().Set("ETag", `"x"`)
		w.Header().Set("Content-Length", "1")
		w.WriteHeader(http.StatusOK)
	case http.MethodPut:
		w.Header().Set("ETag", `"x"`)
		w.WriteHeader(http.StatusOK)
	default:
		w.WriteHeader(http.StatusOK)
	}
}

type cancelUploader struct {
	mc     *minio.Client
	bucket string
}

func (u *cancelUploader) Bucket() string    { return u.bucket }
func (u *cancelUploader) KeyPrefix() string { return "test-prefix" }
func (u *cancelUploader) Mc() *minio.Client { return u.mc }

func newCancelRig(t *testing.T, s3 *slowS3, chunks int) (*cancelUploader, string) {
	t.Helper()
	srv := httptest.NewServer(s3)
	t.Cleanup(srv.Close)
	u, _ := url.Parse(srv.URL)
	mc, err := minio.New(u.Host, &minio.Options{
		Creds: credentials.NewStaticV4("test", "testtest", ""), Region: "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	path := filepath.Join(dir, "rootfs.ext4")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, ChunkSize)
	for i := 0; i < chunks; i++ { // distinct chunks: no within-file dedup
		_, _ = rand.Read(buf)
		if _, err := f.Write(buf); err != nil {
			t.Fatal(err)
		}
	}
	_ = f.Close()
	return &cancelUploader{mc: mc, bucket: "cas-test"}, path
}

// unwind measures how long ChunkAndUpload takes to return after its context is
// cancelled mid-upload.
func unwind(t *testing.T, s3 *slowS3, chunks, parallel int, slowPrime time.Duration) time.Duration {
	t.Helper()
	up, path := newCancelRig(t, s3, chunks)
	if slowPrime > 0 {
		// One disk: cache writes share its bandwidth, so they drain one at a time
		// (slowPrime per 1 MiB chunk) while the producer queues them much faster.
		var disk sync.Mutex
		orig := primeLocal
		primeLocal = func(sha string, data []byte) {
			disk.Lock()
			time.Sleep(slowPrime)
			disk.Unlock()
			orig(sha, data)
		}
		t.Cleanup(func() { primeLocal = orig })
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan time.Time, 1)
	go func() {
		_, _ = ChunkAndUpload(ctx, up, path, "sbx_cancel", UploadOptions{Parallelism: parallel, ManifestKey: "m"})
		done <- time.Now()
	}()
	time.Sleep(300 * time.Millisecond) // well into the upload
	t0 := time.Now()
	cancel()
	select {
	case at := <-done:
		return at.Sub(t0)
	case <-time.After(30 * time.Second):
		t.Fatal("ChunkAndUpload did not return within 30 s of cancel")
		return 0
	}
}

func TestChunkAndUpload_CancelReturnsPromptly_NewChunks(t *testing.T) {
	d := unwind(t, &slowS3{delay: 40 * time.Millisecond}, 256, 16, 0)
	t.Logf("unwind after cancel (new chunks, 40 ms S3): %s", d)
	// The bug was 2.4-3.0 s. 1 s still catches it three times over, and a
	// loaded CI box measured 377 ms (2026-10-20) against the old 250 ms line.
	if d > time.Second {
		t.Fatalf("cancelled upload took %s to return; a superseding stop waits for exactly this", d)
	}
}

// The stop-snap rootfs is mostly chunks S3 already has (HEAD 200): each one queues
// a local-cache primer, and the producer queues them far faster than one disk
// writes them. A cancelled upload must not sit draining that backlog — the bytes
// are only a cache warm-up, and the next stop is waiting.
func TestChunkAndUpload_CancelDoesNotWaitForQueuedCachePrimers(t *testing.T) {
	d := unwind(t, &slowS3{delay: 5 * time.Millisecond, exists: true}, 1024, 16, 3*time.Millisecond)
	t.Logf("unwind after cancel (dedup hits, cache disk 3 ms/MiB): %s", d)
	if d > time.Second {
		t.Fatalf("cancelled upload took %s to return, waiting on cache primers", d)
	}
}

// A cancelled upload reports the cancellation and publishes no manifest.
func TestChunkAndUpload_CancelReturnsErrorAndNoManifest(t *testing.T) {
	s3 := &slowS3{delay: 20 * time.Millisecond}
	up, path := newCancelRig(t, s3, 128)
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(150*time.Millisecond, cancel)
	m, err := ChunkAndUpload(ctx, up, path, "sbx_cancel", UploadOptions{Parallelism: 8, ManifestKey: "m"})
	if err == nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("want a context.Canceled error, got m=%v err=%v", m != nil, err)
	}
	if m != nil {
		t.Fatal("a cancelled upload returned a manifest")
	}
}
