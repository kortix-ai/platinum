package cas

import (
	"context"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// A TRANSIENT S3 BLIP MUST NOT KILL A SANDBOX START.
//
// prod, 2026-09-25 12:38, host_12592VNS37J85Q1PYZ4SWQCDK1:
//
//	sandbox.start: snap fetch before start: rootfs materialize:
//	cas.materialize manifest read: Get ".../rootfs.manifest":
//	context deadline exceeded
//
// The GC sweep has retried its manifest fetch since it was written
// (casGCManifestFetchTries = 8, "so a transient S3 blip doesn't needlessly skip
// a sweep"). materialize — the path every sandbox start runs through, with a
// caller waiting on it — had no retry at all.
//
// minio-go's own retries do not close this. It retries 5xx and connection
// errors internally, but every attempt spends the SAME context, so once the
// single 30s deadline fires there is nothing left to retry with. That is why
// the error that reached prod was `context deadline exceeded` and not a status.
// Only an outer attempt with a FRESH deadline recovers it.

// newRetryFake stands up a fakeS3 with one published template and returns
// everything the caller needs to drive a materialize against it.
func newRetryFake(t *testing.T) (*fakeS3, *minio.Client, string, string, string, int64) {
	t.Helper()
	const chunkSize = 512
	const chunks = 4
	const prefix = "test-prefix"
	const tpl = "tpl-manifest-retry"

	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}}
	srv := httptest.NewServer(fake)
	t.Cleanup(srv.Close)

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("parse test server url: %v", err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatalf("minio new: %v", err)
	}

	key := ManifestKey(prefix, tpl)
	publishSmallChunks(t, fake, prefix, key, 0x7C, chunks, chunkSize)
	return fake, mc, prefix, tpl, key, int64(chunks * chunkSize)
}

// shortManifestAttempts makes one attempt cheap so a stall is a deadline rather
// than a slow test, and restores the production value afterwards.
func shortManifestAttempts(t *testing.T, d time.Duration) {
	t.Helper()
	prev := materializeManifestAttemptTimeout
	materializeManifestAttemptTimeout = d
	t.Cleanup(func() { materializeManifestAttemptTimeout = prev })
}

// THE REAL PATH. The first manifest GET outlasts its deadline — exactly the
// prod shape — and the start still succeeds.
//
// On the pre-fix tree this fails with `cas.materialize manifest read: ...
// context deadline exceeded`, which is the production behaviour under test.
func TestManifestRetry_AStalledFirstFetchDoesNotFailTheStart(t *testing.T) {
	shortManifestAttempts(t, 200*time.Millisecond)
	fake, mc, prefix, tpl, key, size := newRetryFake(t)

	var manifestGets int64
	fake.mu.Lock()
	fake.beforeGet = func(k string, _ int) {
		if k != key {
			return
		}
		// Stall the FIRST manifest fetch past its deadline, then answer
		// normally. The endpoint is up the whole time — it is just slow, which
		// is the one shape minio-go cannot retry its way out of.
		if atomic.AddInt64(&manifestGets, 1) == 1 {
			time.Sleep(500 * time.Millisecond)
		}
	}
	fake.mu.Unlock()

	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	err := m.MaterializeFrom(context.Background(), fake.bucket, tpl, key,
		filepath.Join(dir, tpl+".ext4"), size)
	if err != nil {
		t.Fatalf("a single stalled manifest fetch failed the whole start: %v", err)
	}
	if n := atomic.LoadInt64(&manifestGets); n < 2 {
		t.Fatalf("manifest fetched %d time(s) — the retry never happened, so this "+
			"test passed for the wrong reason", n)
	}
}

// THE NEGATIVE CONTROL. An endpoint that stalls EVERY attempt still fails —
// fail-closed is preserved — and the error proves the whole budget was spent
// rather than one attempt being reported as four.
func TestManifestRetry_AnEndpointThatNeverAnswersStillFailsClosed(t *testing.T) {
	shortManifestAttempts(t, 150*time.Millisecond)
	fake, mc, prefix, tpl, key, size := newRetryFake(t)

	var manifestGets int64
	fake.mu.Lock()
	fake.beforeGet = func(k string, _ int) {
		if k == key {
			atomic.AddInt64(&manifestGets, 1)
			time.Sleep(400 * time.Millisecond)
		}
	}
	fake.mu.Unlock()

	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	err := m.MaterializeFrom(context.Background(), fake.bucket, tpl, key,
		filepath.Join(dir, tpl+".ext4"), size)
	if err == nil {
		t.Fatal("a manifest that never arrives must fail the materialize")
	}
	if !strings.Contains(err.Error(), "after") {
		t.Fatalf("error does not report the exhausted budget: %v", err)
	}
	if n := atomic.LoadInt64(&manifestGets); n != casMaterializeManifestTries {
		t.Fatalf("spent %d attempt(s), budget is %d — the loop is not running the "+
			"budget it advertises", n, casMaterializeManifestTries)
	}
}

// The structural half, mirroring gc_window_test.go: a budget that shrinks back
// to 1 is the bug returning, and it would return silently.
func TestManifestRetry_TheBudgetIsRealAndTheBareFetchIsGone(t *testing.T) {
	if casMaterializeManifestTries < 3 {
		t.Fatalf("a stalled manifest is a retry, not a failed start: want >= 3 attempts, got %d",
			casMaterializeManifestTries)
	}
	src := stripLineComments(readSelfSource(t, "materialize.go"))
	fn := sliceBetween(src, "func (m *Materializer) doMaterialize(", "\n}\n")
	if fn == "" {
		t.Fatal("doMaterialize not found — this guard has drifted")
	}
	if strings.Contains(fn, "m.mc.GetObject(mctx, bucket, manifestS3Key") {
		t.Fatal("doMaterialize fetches the manifest inline again — one blip, one dead start")
	}
	if !strings.Contains(fn, "m.fetchManifest(ctx, bucket, manifestS3Key)") {
		t.Fatal("doMaterialize no longer goes through the retrying fetch")
	}
	// Each attempt must get a FRESH deadline; reusing one context is the bug.
	one := sliceBetween(src, "func (m *Materializer) fetchManifestOnce(", "\n}\n")
	if !strings.Contains(one, "context.WithTimeout(ctx, materializeManifestAttemptTimeout)") {
		t.Fatal("an attempt does not take its own deadline — retrying inside one " +
			"expired context is what minio-go already does and cannot help")
	}
}
