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

func newCancelRig(t *testing.T, s3 http.Handler, chunks int) (*cancelUploader, string) {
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
func unwind(t *testing.T, s3 *slowS3, chunks, parallel int) time.Duration {
	t.Helper()
	up, path := newCancelRig(t, s3, chunks)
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
	d := unwind(t, &slowS3{delay: 40 * time.Millisecond}, 256, 16)
	t.Logf("unwind after cancel (new chunks, 40 ms S3): %s", d)
	// The bug was 2.4-3.0 s. 1 s still catches it three times over, and a
	// loaded CI box measured 377 ms (2026-10-20) against the old 250 ms line.
	if d > time.Second {
		t.Fatalf("cancelled upload took %s to return; a superseding stop waits for exactly this", d)
	}
}

// Hold every cache-write slot and wait for the last of sixteen sequential HEADs.
// The preceding fifteen workers have queued their primers before releasing their
// upload slots, so cancellation has a known backlog to discard. Actual cache I/O
// is not part of this assertion: the old 1 GiB input and real cache writes also
// put synchronous filesystem calls inside the cancellation clock, rather than
// isolating whether queued primers honor cancellation.
func TestChunkAndUpload_CancelDoesNotWaitForQueuedCachePrimers(t *testing.T) {
	const chunks = 16
	queued := make(chan struct{})
	var heads, manifestPuts, primed atomic.Int64
	s3 := &slowS3{exists: true}
	up, path := newCancelRig(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodHead && heads.Add(1) == chunks {
			close(queued)
			<-r.Context().Done()
			return
		}
		if r.Method == http.MethodPut && r.URL.Path == "/cas-test/m" {
			manifestPuts.Add(1)
		}
		s3.ServeHTTP(w, r)
	}), chunks)

	if len(primeSlots) != 0 {
		t.Fatal("a previous upload left cache-write slots occupied")
	}
	for range cap(primeSlots) {
		primeSlots <- struct{}{}
	}
	orig := primeLocal
	primeLocal = func(string, []byte) { primed.Add(1) }
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	var m *Manifest
	var err error
	var returnedAt time.Time
	go func() {
		m, err = ChunkAndUpload(ctx, up, path, "sbx_cancel", UploadOptions{Parallelism: 1, ManifestKey: "m"})
		returnedAt = time.Now()
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		for range cap(primeSlots) {
			<-primeSlots
		}
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("upload did not finish after releasing fixture cache-write slots")
		}
		primeLocal = orig
	})

	select {
	case <-queued:
	case <-time.After(5 * time.Second):
		t.Fatal("upload did not queue the cache-primer backlog")
	}
	t0 := time.Now()
	cancel()
	select {
	case <-done:
		d := returnedAt.Sub(t0)
		t.Logf("unwind after cancel (15 queued primers, all cache-write slots held): %s", d)
		if d > time.Second {
			t.Fatalf("cancelled upload took %s to return, waiting on queued cache primers", d)
		}
	case <-time.After(time.Second):
		t.Fatal("cancelled upload took over 1s to return, waiting on queued cache primers")
	}
	if m != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("want no manifest and a context.Canceled error, got m=%v err=%v", m != nil, err)
	}
	if n := manifestPuts.Load(); n != 0 {
		t.Fatalf("cancelled upload published %d manifest(s)", n)
	}
	if n := primed.Load(); n != 0 {
		t.Fatalf("cancelled upload ran %d queued cache primer(s)", n)
	}
}

// Cancellation discards queued primers, but must still join a writer that
// already holds a slot. Returning early would let that writer outlive the
// staging clone and local-cache fixture owned by the caller.
func TestChunkAndUpload_CancelWaitsForActiveCachePrimer(t *testing.T) {
	up, path := newCancelRig(t, &slowS3{exists: true}, 1)
	started := make(chan struct{})
	release := make(chan struct{})
	var releaseOnce sync.Once
	releasePrimer := func() { releaseOnce.Do(func() { close(release) }) }
	orig := primeLocal
	primeLocal = func(string, []byte) {
		close(started)
		<-release
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	var m *Manifest
	var err error
	go func() {
		m, err = ChunkAndUpload(ctx, up, path, "sbx_cancel", UploadOptions{Parallelism: 1, ManifestKey: "m"})
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		releasePrimer()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("upload did not finish after releasing fixture cache writer")
		}
		primeLocal = orig
	})

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("cache primer did not start")
	}
	cancel()
	select {
	case <-done:
		t.Fatal("cancelled upload returned while its cache writer was still active")
	case <-time.After(100 * time.Millisecond):
	}
	releasePrimer()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("cancelled upload did not return after its active cache writer finished")
	}
	if m != nil || !errors.Is(err, context.Canceled) {
		t.Fatalf("want no manifest and a context.Canceled error, got m=%v err=%v", m != nil, err)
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
