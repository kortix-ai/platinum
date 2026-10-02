package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeEncodedChunkCache struct {
	mu       sync.Mutex
	getBlob  []byte
	getErr   error
	waitFor  time.Duration
	gets     int
	puts     int
	putSHA   string
	putBlob  []byte
	getCtxOK bool
}

type fakeVerifiedEncodedChunkCache struct {
	*fakeEncodedChunkCache
	verifiedPlaintext []byte
	verifiedGets      int
}

type panickingEncodedChunkCache struct{}

func (panickingEncodedChunkCache) Get(context.Context, string) ([]byte, error) {
	panic("simulated cache client panic")
}

func (panickingEncodedChunkCache) Put(context.Context, string, []byte) error { return nil }

func (f *fakeVerifiedEncodedChunkCache) GetVerified(context.Context, string) ([]byte, []byte, error) {
	f.verifiedGets++
	return append([]byte(nil), f.getBlob...), append([]byte(nil), f.verifiedPlaintext...), f.getErr
}

func (f *fakeEncodedChunkCache) Get(ctx context.Context, _ string) ([]byte, error) {
	f.mu.Lock()
	f.gets++
	f.mu.Unlock()
	if f.waitFor > 0 {
		t := time.NewTimer(f.waitFor)
		defer t.Stop()
		select {
		case <-ctx.Done():
			f.mu.Lock()
			f.getCtxOK = true
			f.mu.Unlock()
			return nil, ctx.Err()
		case <-t.C:
		}
	}
	return append([]byte(nil), f.getBlob...), f.getErr
}

func (f *fakeEncodedChunkCache) Put(_ context.Context, sha string, blob []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.puts++
	f.putSHA = sha
	f.putBlob = append([]byte(nil), blob...)
	return nil
}

func (f *fakeEncodedChunkCache) counts() (gets, puts int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.gets, f.puts
}

func testChunk(content []byte) (sha string) {
	h := sha256.Sum256(content)
	return hex.EncodeToString(h[:])
}

func newL2TestMaterializer(cache EncodedChunkCache, timeout time.Duration) *Materializer {
	return NewMaterializerWithOptions(nil, "home-bucket", "home-prefix", MaterializerOptions{
		EncodedChunkCache:        cache,
		EncodedChunkCacheTimeout: timeout,
	})
}

func TestMaterializeContainsChunkWorkerPanic(t *testing.T) {
	r := newRig(t, "worker-panic")
	content := bytes.Repeat([]byte("non-zero chunk data"), 64*1024)
	r.publish(content)
	r.m.encodedChunkCache = panickingEncodedChunkCache{}
	r.m.encodedChunkCacheTimeout = time.Second

	err := r.materialize(int64(len(content)))
	if err == nil || !strings.Contains(err.Error(), "worker panic") {
		t.Fatalf("materialize error = %v, want contained worker panic", err)
	}
	if got := len(materializeInflight); got != 0 {
		t.Fatalf("materialize slots leaked after panic: %d", got)
	}
	if _, statErr := os.Stat(r.rootfs); !os.IsNotExist(statErr) {
		t.Fatalf("partial rootfs was published after panic: %v", statErr)
	}
}

func TestFetchChunkL1HitDoesNotConsultL2OrS3(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := []byte("already verified local chunk")
	sha := testChunk(raw)
	if err := publishChunkFile(LocalChunkPath(sha), raw); err != nil {
		t.Fatal(err)
	}
	cache := &fakeEncodedChunkCache{getErr: errors.New("must not be called")}
	m := newL2TestMaterializer(cache, 10*time.Millisecond)
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		t.Fatal("S3 called on L1 hit")
		return nil, nil
	}

	got, source, err := m.fetchChunk(context.Background(), "home-bucket", sha, len(raw), "p")
	if err != nil {
		t.Fatal(err)
	}
	if source != ChunkSourceL1 || !bytes.Equal(got, raw) {
		t.Fatalf("got source=%v data=%q, want L1 %q", source, got, raw)
	}
	if gets, puts := cache.counts(); gets != 0 || puts != 0 {
		t.Fatalf("L1 hit touched L2: gets=%d puts=%d", gets, puts)
	}
}

func TestFetchChunkL2HitSkipsS3AndPublishesRawL1(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("verified-regional-data"), 1024)
	sha := testChunk(raw)
	encoded := encodeChunk(raw)
	cache := &fakeEncodedChunkCache{getBlob: encoded}
	m := newL2TestMaterializer(cache, 50*time.Millisecond)
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		t.Fatal("S3 called on L2 hit")
		return nil, nil
	}

	got, source, err := m.fetchChunk(context.Background(), "home-bucket", sha, len(raw), "p")
	if err != nil {
		t.Fatal(err)
	}
	if source != ChunkSourceL2 || !bytes.Equal(got, raw) {
		t.Fatalf("got source=%v len=%d, want L2 len=%d", source, len(got), len(raw))
	}
	local, err := os.ReadFile(LocalChunkPath(sha))
	if err != nil {
		t.Fatalf("read L1: %v", err)
	}
	if !bytes.Equal(local, raw) {
		t.Fatal("L1 contains encoded or incorrect bytes after L2 hit")
	}
	if gets, puts := cache.counts(); gets != 1 || puts != 0 {
		t.Fatalf("unexpected L2 calls: gets=%d puts=%d", gets, puts)
	}
}

func TestFetchChunkL2VerifiedFastPathDoesNotDecodeTransportAgain(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("decoded-once"), 1024)
	sha := testChunk(raw)
	cache := &fakeVerifiedEncodedChunkCache{
		fakeEncodedChunkCache: &fakeEncodedChunkCache{
			// This is deliberately not a valid transport object. If Materializer
			// decodes it again instead of accepting the verifier result, the test
			// returns the wrong plaintext.
			getBlob: []byte("already-consumed-transport"),
		},
		verifiedPlaintext: raw,
	}
	m := newL2TestMaterializer(cache, 50*time.Millisecond)
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		t.Fatal("S3 called on verified L2 hit")
		return nil, nil
	}

	got, source, err := m.fetchChunk(context.Background(), "home-bucket", sha, len(raw), "p")
	if err != nil || source != ChunkSourceL2 || !bytes.Equal(got, raw) {
		t.Fatalf("source=%v len=%d err=%v", source, len(got), err)
	}
	if cache.verifiedGets != 1 {
		t.Fatalf("verified gets=%d, want one", cache.verifiedGets)
	}
	if gets, _ := cache.counts(); gets != 0 {
		t.Fatalf("legacy Get called %d times", gets)
	}
}

func TestFetchChunkL2FailuresFailOpenToS3AndFillL2(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 32*1024)
	sha := testChunk(raw)
	goodBlob := encodeChunk(raw)
	tests := []struct {
		name    string
		cache   *fakeEncodedChunkCache
		timeout time.Duration
	}{
		{name: "miss", cache: &fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, timeout: 20 * time.Millisecond},
		{name: "transport error", cache: &fakeEncodedChunkCache{getErr: errors.New("connection reset")}, timeout: 20 * time.Millisecond},
		{name: "corrupt", cache: &fakeEncodedChunkCache{getBlob: []byte("wrong bytes")}, timeout: 20 * time.Millisecond},
		{name: "timeout", cache: &fakeEncodedChunkCache{waitFor: time.Second}, timeout: 10 * time.Millisecond},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			withChunkCache(t, t.TempDir())
			m := newL2TestMaterializer(tc.cache, tc.timeout)
			var s3Calls int
			m.getChunkBlob = func(_ context.Context, bucket, key string) ([]byte, error) {
				s3Calls++
				if bucket != "resolved-bucket" {
					t.Fatalf("S3 bucket=%q, want resolved-bucket", bucket)
				}
				wantKey := path.Join("foreign-prefix", ChunkKeyPrefix, sha[:2], sha)
				if key != wantKey {
					t.Fatalf("S3 key=%q, want %q", key, wantKey)
				}
				return goodBlob, nil
			}

			started := time.Now()
			got, source, err := m.fetchChunk(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
			if err != nil {
				t.Fatal(err)
			}
			if source != ChunkSourceS3 || !bytes.Equal(got, raw) || s3Calls != 1 {
				t.Fatalf("got source=%v len=%d s3Calls=%d", source, len(got), s3Calls)
			}
			if tc.name == "timeout" {
				if elapsed := time.Since(started); elapsed > 250*time.Millisecond {
					t.Fatalf("L2 timeout did not fail open promptly: %s", elapsed)
				}
				tc.cache.mu.Lock()
				ctxOK := tc.cache.getCtxOK
				tc.cache.mu.Unlock()
				if !ctxOK {
					t.Fatal("L2 Get did not observe its deadline")
				}
			}
			if gets, puts := tc.cache.counts(); gets != 1 || puts != 1 {
				t.Fatalf("expected one L2 Get and one verified fill, got gets=%d puts=%d", gets, puts)
			}
			if tc.cache.putSHA != sha || !bytes.Equal(tc.cache.putBlob, goodBlob) {
				t.Fatal("L2 fill did not receive the verified S3 transport blob")
			}
		})
	}
}

func TestFetchChunkCoalescesSharedSHAAcrossConcurrentMaterializations(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("shared-resume-chunk"), 1024)
	sha := testChunk(raw)
	encoded := encodeChunk(raw)
	cache := &fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}
	m := newL2TestMaterializer(cache, 50*time.Millisecond)
	entered := make(chan struct{})
	release := make(chan struct{})
	var s3Calls atomic.Int32
	m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
		if s3Calls.Add(1) == 1 {
			close(entered)
		}
		<-release
		return encoded, nil
	}

	const callers = 50
	start := make(chan struct{})
	errs := make(chan error, callers)
	var wg sync.WaitGroup
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			got, source, err := m.fetchChunk(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
			if err == nil && (source != ChunkSourceS3 || !bytes.Equal(got, raw)) {
				err = errors.New("coalesced caller received wrong source or bytes")
			}
			errs <- err
		}()
	}
	close(start)
	<-entered
	time.Sleep(10 * time.Millisecond)
	if got := s3Calls.Load(); got != 1 {
		t.Fatalf("S3 calls while leader blocked=%d, want 1", got)
	}
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got := s3Calls.Load(); got != 1 {
		t.Fatalf("S3 calls=%d, want one shared fetch", got)
	}
	if gets, puts := cache.counts(); gets != 1 || puts != 1 {
		t.Fatalf("L2 calls gets=%d puts=%d, want one miss and one fill", gets, puts)
	}
}

func TestFetchChunkUsesResolvedForeignBucketWithoutL2(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := []byte("foreign bucket content")
	sha := testChunk(raw)
	m := NewMaterializer(nil, "home-bucket", "home-prefix")
	var gotBucket string
	m.getChunkBlob = func(_ context.Context, bucket, _ string) ([]byte, error) {
		gotBucket = bucket
		return raw, nil
	}

	got, source, err := m.fetchChunk(context.Background(), "foreign-bucket", sha, len(raw), "foreign-prefix")
	if err != nil {
		t.Fatal(err)
	}
	if gotBucket != "foreign-bucket" || source != ChunkSourceS3 || !bytes.Equal(got, raw) {
		t.Fatalf("bucket=%q source=%v data=%q", gotBucket, source, got)
	}
}

func TestFetchChunkQuarantineRecoveryDoesNotFillL2(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("quarantine recovery stays diagnostic"), 512)
	sha := testChunk(raw)
	encoded := encodeChunk(raw)
	cache := &fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}
	m := newL2TestMaterializer(cache, 50*time.Millisecond)
	liveKey := path.Join("foreign-prefix", ChunkKeyPrefix, sha[:2], sha)
	trashKey := TrashChunkKey("foreign-prefix", sha)
	var liveCalls, trashCalls int
	m.getChunkBlob = func(_ context.Context, bucket, key string) ([]byte, error) {
		if bucket != "resolved-bucket" {
			t.Fatalf("S3 bucket=%q, want resolved-bucket", bucket)
		}
		switch key {
		case liveKey:
			liveCalls++
			return nil, errors.New("live authoritative key missing")
		case trashKey:
			trashCalls++
			return encoded, nil
		default:
			t.Fatalf("unexpected S3 key %q", key)
			return nil, nil
		}
	}

	got, source, err := m.fetchChunk(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
	if err != nil {
		t.Fatal(err)
	}
	if source != ChunkSourceTrash || !bytes.Equal(got, raw) {
		t.Fatalf("got source=%v len=%d, want verified quarantine recovery", source, len(got))
	}
	if liveCalls != chunkFetchTries || trashCalls != 1 {
		t.Fatalf("S3 calls live=%d trash=%d", liveCalls, trashCalls)
	}
	if gets, puts := cache.counts(); gets != 1 || puts != 0 {
		t.Fatalf("quarantine recovery touched L2: gets=%d puts=%d", gets, puts)
	}
	local, err := os.ReadFile(LocalChunkPath(sha))
	if err != nil || !bytes.Equal(local, raw) {
		t.Fatalf("verified quarantine bytes were not restored to L1: err=%v", err)
	}
}

func TestEncodedChunkCacheMissAliasesFilesystemNotExist(t *testing.T) {
	if !errors.Is(ErrEncodedChunkCacheMiss, os.ErrNotExist) {
		t.Fatal("cache miss sentinel must interoperate with dependency-neutral filesystem not-exist errors")
	}
}

func TestEncodedChunkCacheFallbackLoggingIsRateLimited(t *testing.T) {
	m := NewMaterializer(nil, "bucket", "prefix")
	m.logEncodedChunkCacheFallback("unavailable", "first", errors.New("down"))
	first := m.l2FallbackLastLog.Load()
	if first == 0 {
		t.Fatal("first fallback did not reserve a log interval")
	}
	m.logEncodedChunkCacheFallback("unavailable", "second", errors.New("still down"))
	if got := m.l2FallbackLastLog.Load(); got != first {
		t.Fatalf("second fallback advanced log interval: got=%d want=%d", got, first)
	}
	if got := m.l2FallbackSuppressed.Load(); got != 1 {
		t.Fatalf("suppressed=%d, want 1", got)
	}
}

func TestFetchChunkStalledS3GetIsAbandonedAndRetried(t *testing.T) {
	withChunkCache(t, t.TempDir())
	raw := bytes.Repeat([]byte("stalled-then-served"), 1024)
	sha := testChunk(raw)
	m := newL2TestMaterializer(&fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, 10*time.Millisecond)
	var budgets []time.Duration
	m.getChunkBlob = func(ctx context.Context, _, _ string) ([]byte, error) {
		deadline, ok := ctx.Deadline()
		if !ok {
			t.Fatal("chunk GET has no per-attempt deadline")
		}
		budgets = append(budgets, time.Until(deadline))
		if len(budgets) == 1 {
			// A stalled connection: nothing comes back until the deadline.
			return nil, context.DeadlineExceeded
		}
		return encodeChunk(raw), nil
	}

	got, source, err := m.fetchChunk(context.Background(), "home-bucket", sha, len(raw), "p")
	if err != nil {
		t.Fatal(err)
	}
	if source != ChunkSourceS3 || !bytes.Equal(got, raw) {
		t.Fatalf("got source=%v len=%d, want S3 len=%d", source, len(got), len(raw))
	}
	if len(budgets) != 2 {
		t.Fatalf("S3 GETs = %d, want 2", len(budgets))
	}
	if budgets[0] > chunkGetTimeout(0) || budgets[0] < chunkGetTimeout(0)-time.Second {
		t.Fatalf("first attempt budget = %v, want ~%v", budgets[0], chunkGetTimeout(0))
	}
	if budgets[1] <= budgets[0] {
		t.Fatalf("retry budget %v did not grow past first %v", budgets[1], budgets[0])
	}
}
