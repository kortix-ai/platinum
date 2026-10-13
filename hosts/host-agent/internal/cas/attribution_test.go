package cas

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"log"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// mapEncodedChunkCache is a per-SHA fake L2, unlike fakeEncodedChunkCache
// (materialize_l2_test.go), which answers every Get with the same blob
// regardless of key. Attribution tests materialize more than one distinct
// chunk through L2 at once, so the fake needs to tell them apart.
type mapEncodedChunkCache struct {
	mu    sync.Mutex
	blobs map[string][]byte
	gets  map[string]int
	puts  map[string]int
}

func newMapEncodedChunkCache() *mapEncodedChunkCache {
	return &mapEncodedChunkCache{blobs: map[string][]byte{}, gets: map[string]int{}, puts: map[string]int{}}
}

func (c *mapEncodedChunkCache) Get(_ context.Context, sha string) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.gets[sha]++
	blob, ok := c.blobs[sha]
	if !ok {
		return nil, ErrEncodedChunkCacheMiss
	}
	return append([]byte(nil), blob...), nil
}

func (c *mapEncodedChunkCache) Put(_ context.Context, sha string, blob []byte) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.puts[sha]++
	c.blobs[sha] = append([]byte(nil), blob...)
	return nil
}

func (c *mapEncodedChunkCache) seed(sha string, blob []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.blobs[sha] = append([]byte(nil), blob...)
}

// disabledEncodedChunkCache models a host the control plane has never granted
// L2 — every call returns the dependency-neutral disabled sentinel, exactly
// like a real regionalcache.Manager with no grant.
type disabledEncodedChunkCache struct{}

func (disabledEncodedChunkCache) Get(context.Context, string) ([]byte, error) {
	return nil, ErrEncodedChunkCacheDisabled
}
func (disabledEncodedChunkCache) Put(context.Context, string, []byte) error {
	return ErrEncodedChunkCacheDisabled
}

func shaHex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// newMinioRig sets up a bare fakeS3 + real minio client, for tests that need
// direct control over the manifest (shared chunks across templates,
// deliberately non-tagged content) rather than newRig's single-template
// convenience wrapper.
func newMinioRig(t *testing.T, delay time.Duration) (*fakeS3, *minio.Client, string) {
	t.Helper()
	fake := &fakeS3{bucket: "cas-test", objs: map[string][]byte{}, delay: delay}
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
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "chunks"))
	return fake, mc, dir
}

// publishIdenticalManifest writes a manifest whose chunk content depends only
// on (chunks, size) — no per-call tag — so calling it twice under different
// manifest keys produces the SAME chunk SHAs both times. That is what lets a
// test force two different templates to share (and coalesce on) one fetch.
func publishIdenticalManifest(t *testing.T, fake *fakeS3, prefix, manifestKey string, chunks, size int) {
	t.Helper()
	man := &Manifest{Version: ManifestVersion, ChunkSize: size, HashAlgo: "sha256"}
	for c := 0; c < chunks; c++ {
		blob := make([]byte, size)
		for i := range blob {
			blob[i] = byte(i*7) ^ byte(c*11) ^ byte(i>>3)
		}
		sha := shaHex(blob)
		man.Chunks = append(man.Chunks, sha)
		fake.put(ChunkKey(prefix, sha), blob)
	}
	man.ChunkCount = len(man.Chunks)
	man.TotalSize = int64(chunks * size)
	if err := man.Validate(); err != nil {
		t.Fatalf("test manifest invalid: %v", err)
	}
	body, _, err := man.Encode()
	if err != nil {
		t.Fatalf("encode manifest: %v", err)
	}
	fake.put(manifestKey, body)
}

// TestAttribution_PartsSumToChunkCount exercises every tier in one
// materialize (zeroed, L1 clone, L2 hit, S3 hit) and checks the accounting
// identity from plan section 1f, then proves attaching Stats changed nothing
// about what was actually fetched by re-running the identical manifest
// through the plain, non-attributing entry point.
func TestAttribution_PartsSumToChunkCount(t *testing.T) {
	build := func(t *testing.T, l2 EncodedChunkCache) (*rig, []byte, [][]byte) {
		t.Helper()
		r := newRig(t, "tpl-parts-sum")
		segs := make([][]byte, 6)
		segs[0] = make([]byte, ChunkSize) // all-zero -> the zeroed fast path
		for i := 1; i < len(segs); i++ {
			seg := make([]byte, ChunkSize)
			for j := range seg {
				seg[j] = byte((i*97 + j*13) ^ (j >> 4))
			}
			segs[i] = seg
		}
		var content []byte
		for _, s := range segs {
			content = append(content, s...)
		}
		r.publish(content)
		if l2 != nil {
			r.m.encodedChunkCache = l2
			r.m.encodedChunkCacheTimeout = 50 * time.Millisecond
		}
		return r, content, segs
	}

	l2cache := newMapEncodedChunkCache()
	r, content, segs := build(t, l2cache)

	// segs[1]: pre-published to L1 before materializing at all.
	if err := publishChunkFile(LocalChunkPath(shaHex(segs[1])), segs[1]); err != nil {
		t.Fatal(err)
	}
	// segs[2], segs[3]: already sitting in L2.
	l2cache.seed(shaHex(segs[2]), encodeChunk(segs[2]))
	l2cache.seed(shaHex(segs[3]), encodeChunk(segs[3]))
	// segs[4], segs[5]: no seam at all — S3 only.

	var stats MaterializeStats
	if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
		Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
		RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
	}); err != nil {
		t.Fatal(err)
	}

	if stats.Outcome != materializeOutcomeMaterialized {
		t.Fatalf("Outcome = %q, want %q", stats.Outcome, materializeOutcomeMaterialized)
	}
	if stats.Chunks != int64(len(segs)) {
		t.Fatalf("Chunks = %d, want %d", stats.Chunks, len(segs))
	}
	// Whether the pre-seeded chunk lands as l1_clone or l1_read depends on
	// whether this filesystem supports reflink (darwin and CI's plain ext4
	// runner do not) — so the identity is checked on the SUM, never on any
	// one tier alone.
	if sum := stats.Zeroed + stats.L1Clone + stats.L1Read + stats.L2Hit + stats.S3Hit + stats.TrashHit; sum != stats.Chunks {
		t.Fatalf("zeroed+l1_clone+l1_read+l2_hit+s3_hit+trash_hit = %d, want %d (chunks)", sum, stats.Chunks)
	}
	if stats.Zeroed != 1 {
		t.Fatalf("Zeroed = %d, want 1", stats.Zeroed)
	}
	if got := stats.L1Clone + stats.L1Read; got != 1 {
		t.Fatalf("L1Clone+L1Read = %d, want 1 (the pre-seeded chunk)", got)
	}
	if stats.L2Hit != 2 || stats.BytesL2 != 2*ChunkSize {
		t.Fatalf("L2Hit=%d BytesL2=%d, want 2/%d", stats.L2Hit, stats.BytesL2, 2*ChunkSize)
	}
	if stats.S3Hit != 2 || stats.BytesS3 != 2*ChunkSize {
		t.Fatalf("S3Hit=%d BytesS3=%d, want 2/%d", stats.S3Hit, stats.BytesS3, 2*ChunkSize)
	}

	// Byte-identical, second run through the plain entry point.
	l2cache2 := newMapEncodedChunkCache()
	r2, content2, segs2 := build(t, l2cache2)
	if !bytes.Equal(content, content2) {
		t.Fatal("test setup: the two rigs built different content")
	}
	if err := publishChunkFile(LocalChunkPath(shaHex(segs2[1])), segs2[1]); err != nil {
		t.Fatal(err)
	}
	l2cache2.seed(shaHex(segs2[2]), encodeChunk(segs2[2]))
	l2cache2.seed(shaHex(segs2[3]), encodeChunk(segs2[3]))
	if err := r2.m.MaterializeFrom(context.Background(), r2.bucket, r2.tplID, r2.manifest, r2.rootfs, int64(len(content2))); err != nil {
		t.Fatal(err)
	}

	if !bytes.Equal(r.rootfsBytes(), r2.rootfsBytes()) {
		t.Fatal("MaterializeWith and MaterializeFrom produced different rootfs bytes for identical input")
	}
	if r.fake.getCount() != r2.fake.getCount() {
		t.Fatalf("GET counts differ: with-stats=%d without-stats=%d — attaching Stats changed fetch behaviour",
			r.fake.getCount(), r2.fake.getCount())
	}
	if r.fake.putCount() != r2.fake.putCount() {
		t.Fatalf("PUT counts differ: with-stats=%d without-stats=%d — attaching Stats changed fetch behaviour",
			r.fake.putCount(), r2.fake.putCount())
	}
}

// TestAttribution_FallbackOrderUnchanged pins fetchChunkTraced's classification
// against the same fallback shapes materialize_l2_test.go already proves
// don't change fetch behaviour (TestFetchChunkL2FailuresFailOpenToS3AndFillL2,
// TestFetchChunkQuarantineRecoveryDoesNotFillL2): the trace must agree with
// what actually happened, never just with what the caller hoped happened.
func TestAttribution_FallbackOrderUnchanged(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 32*1024)
	sha := testChunk(raw)
	goodBlob := encodeChunk(raw)

	t.Run("L2 outcomes fail open to S3 with exactly one attempt", func(t *testing.T) {
		tests := []struct {
			name    string
			cache   *fakeEncodedChunkCache
			timeout time.Duration
			wantL2  l2Outcome
		}{
			{name: "miss", cache: &fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}, timeout: 20 * time.Millisecond, wantL2: l2Miss},
			{name: "transport error", cache: &fakeEncodedChunkCache{getErr: errors.New("connection reset")}, timeout: 20 * time.Millisecond, wantL2: l2Error},
			{name: "corrupt", cache: &fakeEncodedChunkCache{getBlob: []byte("wrong bytes")}, timeout: 20 * time.Millisecond, wantL2: l2Error},
			{name: "timeout", cache: &fakeEncodedChunkCache{waitFor: time.Second}, timeout: 10 * time.Millisecond, wantL2: l2Timeout},
		}
		for _, tc := range tests {
			t.Run(tc.name, func(t *testing.T) {
				withChunkCache(t, t.TempDir())
				m := newL2TestMaterializer(tc.cache, tc.timeout)
				var s3Calls int
				m.getChunkBlob = func(context.Context, string, string) ([]byte, error) {
					s3Calls++
					return goodBlob, nil
				}
				data, source, trace, err := m.fetchChunkTraced(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
				if err != nil {
					t.Fatal(err)
				}
				if source != ChunkSourceS3 || !bytes.Equal(data, raw) || s3Calls != 1 {
					t.Fatalf("got source=%v s3Calls=%d", source, s3Calls)
				}
				if trace.l2 != tc.wantL2 {
					t.Fatalf("trace.l2 = %v, want %v", trace.l2, tc.wantL2)
				}
				if trace.s3Attempts != 1 || trace.s3Errors != 0 {
					t.Fatalf("trace.s3Attempts=%d s3Errors=%d, want 1/0", trace.s3Attempts, trace.s3Errors)
				}
				if trace.fill != fillAccepted {
					t.Fatalf("trace.fill = %v, want fillAccepted", trace.fill)
				}
				if gets, puts := tc.cache.counts(); gets != 1 || puts != 1 {
					t.Fatalf("cache gets=%d puts=%d, want 1/1", gets, puts)
				}
			})
		}
	})

	t.Run("S3 exhausted falls to trash without offering a fill", func(t *testing.T) {
		withChunkCache(t, t.TempDir())
		cache := &fakeEncodedChunkCache{getErr: ErrEncodedChunkCacheMiss}
		m := newL2TestMaterializer(cache, 20*time.Millisecond)
		liveKey := ChunkKey("foreign-prefix", sha)
		trashKey := TrashChunkKey("foreign-prefix", sha)
		var liveCalls, trashCalls int
		m.getChunkBlob = func(_ context.Context, bucket, key string) ([]byte, error) {
			switch key {
			case liveKey:
				liveCalls++
				return nil, errors.New("live authoritative key missing")
			case trashKey:
				trashCalls++
				return goodBlob, nil
			default:
				t.Fatalf("unexpected S3 key %q", key)
				return nil, nil
			}
		}
		data, source, trace, err := m.fetchChunkTraced(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
		if err != nil {
			t.Fatal(err)
		}
		if source != ChunkSourceTrash || !bytes.Equal(data, raw) {
			t.Fatalf("source=%v, want trash", source)
		}
		if int(trace.s3Attempts) != chunkFetchTries || int(trace.s3Errors) != chunkFetchTries {
			t.Fatalf("trace s3Attempts=%d s3Errors=%d, want %d/%d", trace.s3Attempts, trace.s3Errors, chunkFetchTries, chunkFetchTries)
		}
		if !trace.trash {
			t.Fatal("trace.trash = false, want true")
		}
		if trace.fill != fillNone {
			t.Fatalf("trace.fill = %v, want fillNone — a quarantine read must not offer a fill", trace.fill)
		}
		if liveCalls != chunkFetchTries || trashCalls != 1 {
			t.Fatalf("S3 calls live=%d trash=%d", liveCalls, trashCalls)
		}
	})
}

// TestAttribution_DisabledL2IsNotAnAttempt is the regression this whole PR
// exists to prevent: a host the control plane has never granted L2 must not
// be counted as an L2 attempt, or a fleet where most hosts are ungranted
// would report a fabricated L2 error rate (plan finding 0.2).
func TestAttribution_DisabledL2IsNotAnAttempt(t *testing.T) {
	r := newRig(t, "tpl-l2-disabled")
	r.m.encodedChunkCache = disabledEncodedChunkCache{}
	r.m.encodedChunkCacheTimeout = 20 * time.Millisecond
	content := bytes.Repeat([]byte("s3-served-when-l2-is-disabled"), 128*1024) // several chunks, none all-zero

	r.publish(content)
	var stats MaterializeStats
	if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
		Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
		RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
	}); err != nil {
		t.Fatal(err)
	}

	if stats.L2Attempts != 0 {
		t.Fatalf("L2Attempts = %d, want 0 — a disabled host never sent a request", stats.L2Attempts)
	}
	if stats.L2Errors != 0 {
		t.Fatalf("L2Errors = %d, want 0 — disabled must never inflate the error rate", stats.L2Errors)
	}
	if stats.L2Disabled != stats.Chunks {
		t.Fatalf("L2Disabled = %d, want %d (every chunk)", stats.L2Disabled, stats.Chunks)
	}
	if stats.S3Hit != stats.Chunks {
		t.Fatalf("S3Hit = %d, want %d — every chunk falls open to S3", stats.S3Hit, stats.Chunks)
	}
	if stats.FillDisabled != stats.S3Hit {
		t.Fatalf("FillDisabled = %d, want %d (one fill offer per S3 hit)", stats.FillDisabled, stats.S3Hit)
	}
	// The existing rate limiter must still have fired — disabled is not a
	// miss, so the fallback log path (unchanged) still reserves an interval.
	if r.m.l2FallbackLastLog.Load() == 0 {
		t.Fatal("a disabled L2 must still be visible through the existing fallback log limiter")
	}
}

// TestAttribution_CoalescedFollowersCountButDoNotSample pins design decision
// (a): a follower shares the leader's bytes and its own genuine wait, so it
// counts toward the source hit and the fetch-latency sample, but records no
// L2/S3 histogram sample and no fill outcome of its own — those requests were
// never made by the follower, and double-counting them would multiply the
// fleet's real request rate by however many templates share the chunk.
func TestAttribution_CoalescedFollowersCountButDoNotSample(t *testing.T) {
	t.Run("one leader, many followers", func(t *testing.T) {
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
		type result struct {
			trace fetchTrace
			err   error
		}
		results := make(chan result, callers)
		var wg sync.WaitGroup
		for i := 0; i < callers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				<-start
				_, _, trace, err := m.fetchChunkTraced(context.Background(), "resolved-bucket", sha, len(raw), "foreign-prefix")
				results <- result{trace, err}
			}()
		}
		close(start)
		<-entered
		time.Sleep(10 * time.Millisecond)
		close(release)
		wg.Wait()
		close(results)

		var leaders, followers int
		for r := range results {
			if r.err != nil {
				t.Fatal(r.err)
			}
			if r.trace.coalesced {
				followers++
			} else {
				leaders++
			}
		}
		if leaders != 1 || followers != callers-1 {
			t.Fatalf("leaders=%d followers=%d, want 1/%d", leaders, followers, callers-1)
		}
	})

	t.Run("two materializes sharing every chunk", func(t *testing.T) {
		const chunkSize = 4096
		const chunks = 8
		fake, mc, dir := newMinioRig(t, 60*time.Millisecond)
		const prefix = "attrib-share-prefix"
		m := NewMaterializer(mc, fake.bucket, prefix)
		stub := &statStub{fn: alwaysETag("etag-current")}
		m.statObject = stub.stat

		tplA, tplB := "tpl-share-a", "tpl-share-b"
		manA, manB := ManifestKey(prefix, tplA), ManifestKey(prefix, tplB)
		publishIdenticalManifest(t, fake, prefix, manA, chunks, chunkSize)
		publishIdenticalManifest(t, fake, prefix, manB, chunks, chunkSize)

		var statsA, statsB MaterializeStats
		var wg sync.WaitGroup
		errs := make(chan error, 2)
		wg.Add(2)
		go func() {
			defer wg.Done()
			errs <- m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: fake.bucket, TemplateID: tplA, ManifestS3Key: manA,
				RootfsPath: filepath.Join(dir, "a.ext4"), ExpectedSize: int64(chunks * chunkSize), Stats: &statsA,
			})
		}()
		go func() {
			defer wg.Done()
			errs <- m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: fake.bucket, TemplateID: tplB, ManifestS3Key: manB,
				RootfsPath: filepath.Join(dir, "b.ext4"), ExpectedSize: int64(chunks * chunkSize), Stats: &statsB,
			})
		}()
		wg.Wait()
		close(errs)
		for e := range errs {
			if e != nil {
				t.Fatal(e)
			}
		}

		if got := statsA.S3Hit + statsB.S3Hit; got != int64(2*chunks) {
			t.Fatalf("total S3Hit = %d, want %d (both materializes served every chunk from SOME tier)", got, 2*chunks)
		}
		if got := statsA.S3Get.Samples + statsB.S3Get.Samples; got != int64(chunks) {
			t.Fatalf("total S3Get.Samples = %d, want %d — only the leader of each chunk samples", got, chunks)
		}
		if got := statsA.Coalesced + statsB.Coalesced; got != int64(chunks) {
			t.Fatalf("total Coalesced = %d, want %d — exactly one follower per shared chunk", got, chunks)
		}
	})
}

// TestAttribution_MaterializeOutcomes checks the three outcomes that never
// reach doMaterialize (fresh, coalesced) plus the one that does (failed),
// against the plain string labels a downstream consumer would match on.
func TestAttribution_MaterializeOutcomes(t *testing.T) {
	t.Run("fresh sidecar with a matching ETag short-circuits", func(t *testing.T) {
		r := newRig(t, "tpl-outcome-fresh")
		content := bytes.Repeat([]byte("fresh-path-content"), 4096)
		r.publish(content)
		r.seedCache(content, "etag-current") // matches newRig's default stub ETag

		var stats MaterializeStats
		if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
			Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
			RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
		}); err != nil {
			t.Fatal(err)
		}
		if stats.Outcome != materializeOutcomeFresh {
			t.Fatalf("Outcome = %q, want %q", stats.Outcome, materializeOutcomeFresh)
		}
		if stats.Chunks != 0 {
			t.Fatalf("Chunks = %d, want 0 — the fresh path never decodes a manifest", stats.Chunks)
		}
	})

	t.Run("two concurrent identical calls: one materialized, one coalesced", func(t *testing.T) {
		r := newRig(t, "tpl-outcome-coalesce")
		r.fake.delay = 60 * time.Millisecond
		content := bytes.Repeat([]byte("same-identity-content"), 4096)
		r.publish(content)

		var stats1, stats2 MaterializeStats
		var wg sync.WaitGroup
		errs := make(chan error, 2)
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- r.m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
				RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats1,
			})
		}()
		time.Sleep(5 * time.Millisecond) // let the first call win the singleflight race
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- r.m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
				RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats2,
			})
		}()
		wg.Wait()
		close(errs)
		for e := range errs {
			if e != nil {
				t.Fatal(e)
			}
		}

		outcomes := []string{stats1.Outcome, stats2.Outcome}
		sort.Strings(outcomes)
		want := []string{materializeOutcomeCoalesced, materializeOutcomeMaterialized}
		sort.Strings(want)
		if outcomes[0] != want[0] || outcomes[1] != want[1] {
			t.Fatalf("outcomes = %v, want one %q and one %q", outcomes, materializeOutcomeMaterialized, materializeOutcomeCoalesced)
		}
	})

	t.Run("a chunk deleted mid-flight fails with chunks set and a partial count", func(t *testing.T) {
		r := newRig(t, "tpl-outcome-failed")
		content := bytes.Repeat([]byte{0x77}, 8*ChunkSize)
		r.publish(content)

		r.fake.mu.Lock()
		manBody := append([]byte(nil), r.fake.objs[r.manifest]...)
		r.fake.mu.Unlock()
		man, err := DecodeManifest(manBody)
		if err != nil {
			t.Fatal(err)
		}
		r.fake.del(ChunkKey(r.prefix, man.Chunks[2]))

		var stats MaterializeStats
		err = r.m.MaterializeWith(context.Background(), MaterializeRequest{
			Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
			RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
		})
		if err == nil {
			t.Fatal("want an error from a materialize with a missing chunk")
		}
		if stats.Outcome != materializeOutcomeFailed {
			t.Fatalf("Outcome = %q, want %q", stats.Outcome, materializeOutcomeFailed)
		}
		if stats.Chunks != int64(man.ChunkCount) {
			t.Fatalf("Chunks = %d, want %d — set from the manifest even on failure", stats.Chunks, man.ChunkCount)
		}
		if sum := stats.Zeroed + stats.L1Clone + stats.L1Read + stats.L2Hit + stats.S3Hit + stats.TrashHit; sum >= stats.Chunks {
			t.Fatalf("parts sum = %d, want a shortfall below Chunks=%d on a failed run", sum, stats.Chunks)
		}
	})

	// The three subtests below cover materializeFrom's early returns that
	// predate any `*stats = MaterializeStats{...}` assignment in the function
	// body: an invalid pinned manifest sha, and the two follower-wait bail-outs
	// (ctx cancelled, timer fired). Before the fix these left stats at its zero
	// value — Outcome == "" — which is not in the documented label set. Every
	// case here must land on one of the four real constants instead.
	t.Run("invalid pinned manifest sha never leaves Outcome empty", func(t *testing.T) {
		r := newRig(t, "tpl-outcome-invalid-sha")
		content := bytes.Repeat([]byte("bad-pin-content"), 100)
		r.publish(content)

		var stats MaterializeStats
		err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
			Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
			RootfsPath: r.rootfs, ExpectedSize: int64(len(content)),
			ManifestSHA256: "not-a-valid-pinned-sha", Stats: &stats,
		})
		if err == nil {
			t.Fatal("want an error from an invalid pinned manifest sha")
		}
		assertValidMaterializeOutcome(t, stats.Outcome)
	})

	t.Run("follower wait timing out never leaves Outcome empty", func(t *testing.T) {
		t.Setenv("PT_CAS_MATERIALIZE_FOLLOWER_TIMEOUT_S", "1")
		r := newRig(t, "tpl-outcome-follower-timeout")
		content := bytes.Repeat([]byte{0x42}, ChunkSize) // exactly one chunk
		r.publish(content)
		// Holds the sole chunk GET open well past the 1s follower timeout, so
		// the leader is still in flight when the follower gives up.
		r.fake.delay = 3 * time.Second

		leaderErrCh := make(chan error, 1)
		go func() {
			leaderErrCh <- r.m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
				RootfsPath: r.rootfs, ExpectedSize: int64(len(content)),
			})
		}()
		time.Sleep(50 * time.Millisecond) // let the leader win the singleflight race

		var stats MaterializeStats
		err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
			Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
			RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
		})
		if err == nil {
			t.Fatal("want an error from a follower that timed out waiting on the leader")
		}
		assertValidMaterializeOutcome(t, stats.Outcome)

		if lerr := <-leaderErrCh; lerr != nil {
			t.Fatalf("leader materialize failed: %v", lerr)
		}
	})

	t.Run("follower ctx cancellation never leaves Outcome empty", func(t *testing.T) {
		r := newRig(t, "tpl-outcome-follower-cancel")
		content := bytes.Repeat([]byte{0x24}, ChunkSize) // exactly one chunk
		r.publish(content)
		r.fake.delay = 2 * time.Second // keeps the leader in flight past the cancel

		leaderErrCh := make(chan error, 1)
		go func() {
			leaderErrCh <- r.m.MaterializeWith(context.Background(), MaterializeRequest{
				Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
				RootfsPath: r.rootfs, ExpectedSize: int64(len(content)),
			})
		}()
		time.Sleep(50 * time.Millisecond) // let the leader win the singleflight race

		ctx, cancel := context.WithCancel(context.Background())
		var stats MaterializeStats
		errCh := make(chan error, 1)
		go func() {
			errCh <- r.m.MaterializeWith(ctx, MaterializeRequest{
				Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
				RootfsPath: r.rootfs, ExpectedSize: int64(len(content)), Stats: &stats,
			})
		}()
		time.Sleep(20 * time.Millisecond) // let the follower actually reach the wait select
		cancel()

		err := <-errCh
		if err == nil {
			t.Fatal("want an error from a follower whose ctx was cancelled while waiting")
		}
		assertValidMaterializeOutcome(t, stats.Outcome)

		if lerr := <-leaderErrCh; lerr != nil {
			t.Fatalf("leader materialize failed: %v", lerr)
		}
	})
}

// assertValidMaterializeOutcome fails the test unless outcome is one of the
// four documented MaterializeStats.Outcome labels — in particular, not the
// empty string a missed `*stats = ...` seed would leave behind.
func assertValidMaterializeOutcome(t *testing.T, outcome string) {
	t.Helper()
	switch outcome {
	case materializeOutcomeFresh, materializeOutcomeMaterialized, materializeOutcomeCoalesced, materializeOutcomeFailed:
		return
	default:
		t.Fatalf("Outcome = %q, want one of fresh/materialized/coalesced/failed", outcome)
	}
}

// TestAttribution_CancellationUnchanged reruns the shape of
// materialize_firsterr_test.go's TestFirstErr_CancelDuringAChunkFailureDoesNotPanic
// with Stats attached: a materialize racing a chunk failure against a
// cancellation must still return one error, on this goroutine, with the host
// slot budget fully drained afterward — attribution must add no new way for
// that race to misbehave.
func TestAttribution_CancellationUnchanged(t *testing.T) {
	const chunkSize = 512
	chunks := 4 * defaultParallelism

	fake, mc, dir := newMinioRig(t, 20*time.Millisecond)
	const prefix = "attrib-firsterr-prefix"
	const tpl = "tpl-attrib-firsterr"
	key := ManifestKey(prefix, tpl)
	publishSmallChunks(t, fake, prefix, key, 0x5B, chunks, chunkSize)

	fake.mu.Lock()
	manBody := fake.objs[key]
	fake.mu.Unlock()
	man, err := DecodeManifest(manBody)
	if err != nil {
		t.Fatalf("decode published manifest: %v", err)
	}
	fake.del(ChunkKey(prefix, man.Chunks[1]))

	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	ctx, cancel := context.WithCancel(context.Background())
	var stats MaterializeStats
	done := make(chan error, 1)
	go func() {
		done <- m.MaterializeWith(ctx, MaterializeRequest{
			Bucket: fake.bucket, TemplateID: tpl, ManifestS3Key: key,
			RootfsPath: filepath.Join(dir, tpl+".ext4"), ExpectedSize: int64(chunks * chunkSize), Stats: &stats,
		})
	}()

	deadline := time.After(10 * time.Second)
	for len(materializeInflight) == 0 {
		select {
		case err := <-done:
			t.Fatalf("materialize finished before it could be cancelled: %v", err)
		case <-deadline:
			t.Fatal("no chunk worker ever took a host slot")
		default:
			time.Sleep(time.Millisecond)
		}
	}
	cancel()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("want an error from a cancelled materialize with a failing chunk")
		}
	case <-time.After(30 * time.Second):
		t.Fatal("cancelled materialize never returned")
	}

	if stats.Outcome != materializeOutcomeFailed {
		t.Fatalf("stats.Outcome = %q, want %q", stats.Outcome, materializeOutcomeFailed)
	}

	waitForDrain := time.After(10 * time.Second)
	for len(materializeInflight) != 0 {
		select {
		case <-waitForDrain:
			t.Fatalf("%d slot(s) leaked after a cancelled materialize", len(materializeInflight))
		default:
			time.Sleep(time.Millisecond)
		}
	}
}

// TestAttribution_ConcurrentAggregationIsRaceFree is the counterpart to
// materialize_inflight_test.go's RealConcurrentMaterializesDoNotMultiplyTheFanout:
// four concurrent MaterializeWith calls, each with its own stats out-param,
// run under -race so any counter shared across the wrong boundary is caught
// by the race detector rather than by an eventually-wrong dashboard.
func TestAttribution_ConcurrentAggregationIsRaceFree(t *testing.T) {
	const materializes = 4
	const chunkSize = 256
	chunksPer := defaultParallelism

	fake, mc, dir := newMinioRig(t, 2*time.Millisecond)
	const prefix = "attrib-race-prefix"
	m := NewMaterializer(mc, fake.bucket, prefix)
	stub := &statStub{fn: alwaysETag("etag-current")}
	m.statObject = stub.stat

	type job struct {
		tpl, manifest, rootfs string
		stats                 MaterializeStats
	}
	jobs := make([]*job, materializes)
	for i := range jobs {
		tpl := "tpl-race-" + strconv.Itoa(i)
		key := ManifestKey(prefix, tpl)
		publishSmallChunks(t, fake, prefix, key, byte(0xC0+i), chunksPer, chunkSize)
		jobs[i] = &job{tpl: tpl, manifest: key, rootfs: filepath.Join(dir, tpl+".ext4")}
	}

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	var wg sync.WaitGroup
	errs := make(chan error, materializes)
	for _, j := range jobs {
		wg.Add(1)
		go func(j *job) {
			defer wg.Done()
			errs <- m.MaterializeWith(ctx, MaterializeRequest{
				Bucket: fake.bucket, TemplateID: j.tpl, ManifestS3Key: j.manifest,
				RootfsPath: j.rootfs, ExpectedSize: int64(chunksPer * chunkSize), Stats: &j.stats,
			})
		}(j)
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		if e != nil {
			t.Fatalf("materialize: %v", e)
		}
	}

	for _, j := range jobs {
		sum := j.stats.Zeroed + j.stats.L1Clone + j.stats.L1Read + j.stats.L2Hit + j.stats.S3Hit + j.stats.TrashHit
		if sum != j.stats.Chunks {
			t.Fatalf("%s: parts sum=%d, chunks=%d", j.tpl, sum, j.stats.Chunks)
		}
		if j.stats.Chunks != int64(chunksPer) {
			t.Fatalf("%s: chunks=%d, want %d", j.tpl, j.stats.Chunks, chunksPer)
		}
		if j.stats.SlotWait.Samples != j.stats.Chunks {
			t.Fatalf("%s: SlotWait.Samples=%d, want %d — every chunk passes through the slot", j.tpl, j.stats.SlotWait.Samples, j.stats.Chunks)
		}
		if j.stats.Outcome != materializeOutcomeMaterialized {
			t.Fatalf("%s: outcome=%q", j.tpl, j.stats.Outcome)
		}
	}
}

// TestAttribution_NilStatsIsTheDefault is the rollback story: every existing
// entry point must keep working with no stats collection at all, and the
// four legacy wrappers must still visibly pass nil rather than silently
// growing their own accumulator.
func TestAttribution_NilStatsIsTheDefault(t *testing.T) {
	t.Run("every entry point still works without stats", func(t *testing.T) {
		r := newRig(t, "tpl-nil-stats")
		content := bytes.Repeat([]byte("nil-stats-content"), 4096)
		r.publish(content)
		manifestSHA := r.manifestSHA()

		if err := r.m.Materialize(context.Background(), r.tplID, r.manifest, filepath.Join(r.dir, "a.ext4"), int64(len(content))); err != nil {
			t.Fatalf("Materialize: %v", err)
		}
		if err := r.m.MaterializePinned(context.Background(), r.tplID, r.manifest, filepath.Join(r.dir, "b.ext4"), int64(len(content)), manifestSHA); err != nil {
			t.Fatalf("MaterializePinned: %v", err)
		}
		if err := r.m.MaterializeFrom(context.Background(), r.bucket, r.tplID, r.manifest, filepath.Join(r.dir, "c.ext4"), int64(len(content))); err != nil {
			t.Fatalf("MaterializeFrom: %v", err)
		}
		if err := r.m.MaterializePinnedFrom(context.Background(), r.bucket, r.tplID, r.manifest, filepath.Join(r.dir, "d.ext4"), int64(len(content)), manifestSHA); err != nil {
			t.Fatalf("MaterializePinnedFrom: %v", err)
		}
		if err := r.m.MaterializeWith(context.Background(), MaterializeRequest{
			Bucket: r.bucket, TemplateID: r.tplID, ManifestS3Key: r.manifest,
			RootfsPath: filepath.Join(r.dir, "e.ext4"), ExpectedSize: int64(len(content)),
		}); err != nil {
			t.Fatalf("MaterializeWith with a nil Stats: %v", err)
		}
	})

	t.Run("the four legacy entry points pass nil through, by source shape", func(t *testing.T) {
		// Both trailing args are nil: the stats out-param AND the lowerIO
		// closure. A legacy entry point is never the background snapshot path,
		// so it neither collects attribution nor idles its I/O — it must pass
		// nil for both or it has grown behaviour it is not supposed to have.
		src := readSelfSource(t, "materialize.go")
		for _, want := range []string{
			`return m.materializeFrom(ctx, "", templateID, manifestS3Key, rootfsPath, expectedSize, "", nil, nil)`,
			`return m.materializeFrom(ctx, "", templateID, manifestS3Key, rootfsPath, expectedSize, manifestSHA256, nil, nil)`,
			`return m.materializeFrom(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedSize, manifestSHA256, nil, nil)`,
			`return m.materializeFrom(ctx, bucket, templateID, manifestS3Key, rootfsPath, expectedSize, "", nil, nil)`,
		} {
			if !strings.Contains(src, want) {
				t.Fatalf("materialize.go no longer contains %q — a legacy entry point may no longer pass nil stats/lowerIO", want)
			}
		}
	})
}

// TestAttribution_ExactlyOneSummaryLine proves the hard rule from plan
// section 3.2: no matter how many chunks a materialize touches, exactly one
// "[cas] materialized" line is emitted, and nothing else noisy rides along
// with it.
func TestAttribution_ExactlyOneSummaryLine(t *testing.T) {
	r := newRig(t, "tpl-one-log-line")
	const chunks = 64
	content := make([]byte, chunks*ChunkSize)
	for i := range content {
		content[i] = byte(i*13) ^ byte(i>>10)
	}
	r.publish(content)

	var buf bytes.Buffer
	oldOut := log.Writer()
	oldFlags := log.Flags()
	log.SetOutput(&buf)
	log.SetFlags(0)
	defer func() {
		log.SetOutput(oldOut)
		log.SetFlags(oldFlags)
	}()

	if err := r.materialize(int64(len(content))); err != nil {
		t.Fatal(err)
	}

	out := strings.TrimRight(buf.String(), "\n")
	var lines []string
	if out != "" {
		lines = strings.Split(out, "\n")
	}
	var summaryLines int
	for _, ln := range lines {
		if strings.Contains(ln, "[cas] materialized") {
			summaryLines++
		}
	}
	if summaryLines != 1 {
		t.Fatalf("summary lines = %d, want exactly 1:\n%s", summaryLines, out)
	}
	if len(lines) >= 10 {
		t.Fatalf("captured %d log lines for a %d-chunk materialize — no per-chunk logging allowed:\n%s", len(lines), chunks, out)
	}
}

// TestLatencyHist_BucketsAreFixedAndClamped pins the histogram edges: strictly
// increasing, a defensive copy on every read, and every duration (including
// the ones a real clock should never produce) landing inside [0, LatencyBuckets).
func TestLatencyHist_BucketsAreFixedAndClamped(t *testing.T) {
	edges := LatencyBucketLE()
	if len(edges) != LatencyBuckets-1 {
		t.Fatalf("LatencyBucketLE length = %d, want %d", len(edges), LatencyBuckets-1)
	}
	for i := 1; i < len(edges); i++ {
		if edges[i] <= edges[i-1] {
			t.Fatalf("edges not strictly increasing at index %d: %v", i, edges)
		}
	}
	edges[0] = -999 // mutate the caller's copy
	if got := LatencyBucketLE(); got[0] == -999 {
		t.Fatal("LatencyBucketLE did not return a defensive copy")
	}

	cases := []time.Duration{
		-time.Millisecond, 0, time.Millisecond, time.Millisecond + time.Nanosecond,
		100 * time.Millisecond, time.Second, time.Hour,
	}
	for _, d := range cases {
		if idx := latencyBucketIndex(d); idx < 0 || idx >= LatencyBuckets {
			t.Fatalf("latencyBucketIndex(%v) = %d, out of range [0,%d)", d, idx, LatencyBuckets)
		}
	}
	if latencyBucketIndex(-time.Millisecond) != 0 || latencyBucketIndex(0) != 0 {
		t.Fatal("non-positive durations must clamp to bucket 0")
	}
	if latencyBucketIndex(time.Millisecond) == latencyBucketIndex(time.Millisecond+time.Nanosecond) {
		t.Fatal("crossing the first edge must move to the next bucket")
	}
	if latencyBucketIndex(time.Hour) != LatencyBuckets-1 {
		t.Fatal("a duration past every finite edge must land in the +Inf bucket")
	}
}

// TestOccupancy_UnionNotSum is design decision (b): occupied_ms is the
// wall-clock UNION of overlapping intervals, not their sum.
func TestOccupancy_UnionNotSum(t *testing.T) {
	var o occupancy
	base := time.Now()
	// Three overlapping intervals, in ms offsets from base: [0,10], [5,20],
	// [15,25]. Union = [0,25] = 25ms. Sum would be 10+15+10 = 35ms.
	o.enter(base)
	o.enter(base.Add(5 * time.Millisecond))
	o.exit(base.Add(10 * time.Millisecond))
	o.enter(base.Add(15 * time.Millisecond))
	o.exit(base.Add(20 * time.Millisecond))
	o.exit(base.Add(25 * time.Millisecond))
	if got := o.totalMS(); got != 25 {
		t.Fatalf("totalMS = %d, want 25 (the union) — 35 would mean it summed the overlapping intervals", got)
	}

	// An unbalanced exit must clamp at zero active rather than go negative.
	var o2 occupancy
	o2.exit(base)
	if o2.active != 0 {
		t.Fatalf("active = %d after an unmatched exit, want clamped to 0", o2.active)
	}
	o2.enter(base)
	o2.exit(base.Add(5 * time.Millisecond))
	if got := o2.totalMS(); got != 5 {
		t.Fatalf("totalMS after recovering from an unbalanced exit = %d, want 5", got)
	}
}
