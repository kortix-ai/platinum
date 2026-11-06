package cas

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

// Freshness tests for the "already materialized" fast path.
//
// What is actually being defended here: on /resume, cmd/host-agent hands
// Materialize the keys vms/<sbxID>/rootfs.manifest and
// vms/<sbxID>/memory.manifest. Those keys are STABLE across snapshot
// generations (uploadVMDirToS3 overwrites them on every pause) and the objects
// behind them keep the same size generation to generation (same ext4 image,
// same guest RAM). So on that path the manifest ETag is the ONLY signal that a
// warm local replica is the CURRENT snapshot rather than the previous one, and
// "HEAD failed, use the local copy" means resuming the guest from an older
// snapshot with every byte written since then silently gone.
//
// The tests drive the real MaterializeFrom against a fake S3 endpoint and
// assert on the BYTES that end up at rootfsPath, not on which branch ran.

// fakeS3 is a minimal object store: GET, HEAD, PUT and server-side COPY over an
// in-memory map, with real ETags and per-object mtimes. Enough for minio-go to
// fetch a manifest and its chunks, and enough to express the CAS-GC race: an
// object's age is what the control-plane sweep classifies on, so a fake that
// answers every Last-Modified with time.Now() cannot show a refresh doing
// anything.
type fakeS3 struct {
	bucket string
	mu     sync.Mutex
	objs   map[string][]byte
	// mtimes holds the Last-Modified served for a key. Absent means "now",
	// which keeps every pre-existing test that never thought about age working
	// exactly as before.
	mtimes map[string]time.Time
	// clock, when set, is the store's notion of now (Last-Modified stamps on
	// PUT and copy, and the default for keys never stamped). Nil = time.Now.
	clock  func() time.Time
	gets   int
	heads  int
	puts   int
	copies int
	// beforeCopy runs inside the copy handler before it looks at the source,
	// which is the only place a test can inject "the sweep moved this object
	// between the writer's HEAD and its refresh" — the race itself.
	beforeCopy func(srcKey string)
	// beforeGet runs before a GET is served, for the one thing a test cannot
	// arrange from outside: an endpoint that ANSWERS but too slowly, so the
	// caller's own deadline fires rather than the server returning a status.
	// That is the only shape minio-go's internal 5xx retry cannot rescue.
	beforeGet func(key string, n int)

	// copyStatus, when non-zero, is returned for every server-side copy instead
	// of performing it: the endpoint is answering, just not usefully. A refresh
	// failing this way must be nothing more than a missed refresh.
	copyStatus int

	// unreadable marks keys whose metadata is served but whose bytes are not:
	// HEAD answers normally, a GET sends its headers and then no body, so the
	// client sees an unexpected EOF. Prod 2026-10-14, chunk c6a050d2…, exactly.
	// A PUT to the key replaces the bytes and clears the mark.
	unreadable map[string]bool

	// Concurrency instrumentation for the fetch-budget tests. `delay` holds each
	// chunk GET open long enough that overlapping requests actually overlap;
	// chunkInflight/chunkPeak track how many are in the handler at once. Chunk
	// GETs only — the manifest GET is not gated by the budget, so counting it
	// would inflate the peak by one per concurrent materialize.
	delay         time.Duration
	chunkInflight int64
	chunkPeak     int64
}

func (f *fakeS3) put(key string, body []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.objs[key] = body
}

func (f *fakeS3) del(key string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.objs, key)
	delete(f.mtimes, key)
}

// setMTime ages an object. Nothing else in the fake writes mtimes for keys the
// test seeded directly, so this is how a test says "this chunk has been sitting
// there long enough for the sweep to be interested in it".
func (f *fakeS3) setMTime(key string, t time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.mtimes == nil {
		f.mtimes = map[string]time.Time{}
	}
	f.mtimes[key] = t
}

func (f *fakeS3) mtime(key string) time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.mtimeLocked(key)
}

func (f *fakeS3) mtimeLocked(key string) time.Time {
	if t, ok := f.mtimes[key]; ok {
		return t
	}
	return f.now()
}

func (f *fakeS3) now() time.Time {
	if f.clock != nil {
		return f.clock().UTC()
	}
	return time.Now().UTC()
}

func (f *fakeS3) getCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.gets
}

func (f *fakeS3) headCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.heads
}

func (f *fakeS3) has(key string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	_, ok := f.objs[key]
	return ok
}

func (f *fakeS3) putCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.puts
}

// copyCount is the number of server-side copies served. Distinct from putCount
// on purpose: the whole claim of the dedup refresh is that it moves an mtime
// WITHOUT re-sending a megabyte, so a test that cannot tell a copy from a PUT
// cannot check the thing that matters.
func (f *fakeS3) copyCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.copies
}

func (f *fakeS3) etagOf(key string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	body, ok := f.objs[key]
	if !ok {
		return ""
	}
	sum := md5.Sum(body)
	return hex.EncodeToString(sum[:])
}

// serveCopy handles a PUT carrying x-amz-copy-source: a server-side copy.
//
// Two properties are modelled because the production code depends on both:
//
//  1. The destination's mtime becomes NOW. That is the entire mechanism of the
//     dedup refresh — bumping LastModified out of the sweep's 48 h cutoff.
//  2. The ETag is UNCHANGED, because the bytes are. Chunks are single-part 1 MiB
//     PUTs, so ETag == content MD5, and a metadata-replacing copy re-writes
//     metadata around identical bytes. The control plane's quarantineChunk
//     refuses to delete a source whose at-rest ETag differs from the one its own
//     copy returned, so a refresh that perturbed ETags would break a guard in a
//     completely different process. The fake computes the ETag from the bytes it
//     stores, so it cannot fake this agreement — it either holds or it does not.
//
// A missing source is a real 404/NoSuchKey, which is how the between-HEAD-and-
// copy race is expressed.
func (f *fakeS3) serveCopy(w http.ResponseWriter, dstKey, copySource string) {
	src := strings.TrimPrefix(copySource, "/")
	src = strings.TrimPrefix(src, f.bucket+"/")
	if f.beforeCopy != nil {
		f.beforeCopy(src)
	}
	if f.copyStatus != 0 {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(f.copyStatus)
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>We encountered an internal error.</Message><Key>`+src+`</Key></Error>`)
		return
	}
	f.mu.Lock()
	body, ok := f.objs[src]
	if ok {
		f.objs[dstKey] = append([]byte(nil), body...)
		if f.mtimes == nil {
			f.mtimes = map[string]time.Time{}
		}
		f.mtimes[dstKey] = f.now()
		f.copies++
	}
	f.mu.Unlock()
	if !ok {
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>`+src+`</Key></Error>`)
		return
	}
	sum := md5.Sum(body)
	etag := hex.EncodeToString(sum[:])
	w.Header().Set("ETag", `"`+etag+`"`)
	w.Header().Set("Content-Type", "application/xml")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><CopyObjectResult><LastModified>`+
		f.now().Format("2006-01-02T15:04:05.000Z")+`</LastModified><ETag>&#34;`+etag+`&#34;</ETag></CopyObjectResult>`)
}

// chunkPeakConcurrency is the high-water mark of simultaneous chunk GETs.
func (f *fakeS3) chunkPeakConcurrency() int64 { return atomic.LoadInt64(&f.chunkPeak) }

func (f *fakeS3) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	key := strings.TrimPrefix(r.URL.Path, "/"+f.bucket+"/")
	if r.Method == http.MethodPut {
		// A PUT carrying x-amz-copy-source is a server-side copy, not an upload:
		// no body crosses the wire and no data PUT is counted. Distinguishing
		// them here is what lets a test assert "one copy, zero PUTs".
		if src := r.Header.Get("x-amz-copy-source"); src != "" {
			f.serveCopy(w, key, src)
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		body = decodeAwsChunked(r, body)
		f.mu.Lock()
		delete(f.unreadable, key)
		f.objs[key] = append([]byte(nil), body...)
		if f.mtimes == nil {
			f.mtimes = map[string]time.Time{}
		}
		f.mtimes[key] = f.now()
		f.puts++
		f.mu.Unlock()
		sum := md5.Sum(body)
		w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
		w.WriteHeader(http.StatusOK)
		return
	}
	f.mu.Lock()
	body, ok := f.objs[key]
	if ok && r.Method == http.MethodGet {
		f.gets++
	}
	if r.Method == http.MethodHead {
		f.heads++
	}
	broken := f.unreadable[key]
	gets := f.gets
	hook := f.beforeGet
	mtime := f.mtimeLocked(key)
	f.mu.Unlock()
	if r.Method == http.MethodGet && hook != nil {
		hook(key, gets)
	}
	if r.Method == http.MethodGet && strings.Contains(key, "/"+ChunkKeyPrefix+"/") {
		n := atomic.AddInt64(&f.chunkInflight, 1)
		for {
			peak := atomic.LoadInt64(&f.chunkPeak)
			if n <= peak || atomic.CompareAndSwapInt64(&f.chunkPeak, peak, n) {
				break
			}
		}
		if f.delay > 0 {
			time.Sleep(f.delay)
		}
		defer atomic.AddInt64(&f.chunkInflight, -1)
	}
	if !ok {
		// A real 404 (NoSuchKey), which minio-go treats as final rather than
		// retrying it the way it retries 5xx — keeps the tests fast.
		w.Header().Set("Content-Type", "application/xml")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>`+key+`</Key></Error>`)
		return
	}
	sum := md5.Sum(body)
	w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
	w.Header().Set("Content-Length", strconv.Itoa(len(body)))
	w.Header().Set("Last-Modified", mtime.Format(http.TimeFormat))
	w.Header().Set("Accept-Ranges", "bytes")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return
	}
	if broken {
		// Headers promise len(body) bytes; returning without writing any makes
		// the server close the connection, which the client reads as EOF.
		w.WriteHeader(http.StatusOK)
		return
	}
	_, _ = w.Write(body)
}

// statStub stands in for the manifest HEAD. Installed on Materializer.statObject
// because minio-go retries 5xx and connection errors inside a single StatObject
// call, so a fake endpoint cannot express "attempt 1 failed, attempt 3
// succeeded" — the exact sequence the bounded retry exists for.
type statStub struct {
	mu    sync.Mutex
	calls int
	fn    func(call int) (minio.ObjectInfo, error)
}

func (s *statStub) stat(_ context.Context, _, _ string) (minio.ObjectInfo, error) {
	s.mu.Lock()
	s.calls++
	n := s.calls
	fn := s.fn
	s.mu.Unlock()
	return fn(n)
}

func (s *statStub) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.calls
}

// alwaysETag answers every HEAD with the same ETag (S3 healthy, manifest whatever).
func alwaysETag(etag string) func(int) (minio.ObjectInfo, error) {
	return func(int) (minio.ObjectInfo, error) { return minio.ObjectInfo{ETag: etag}, nil }
}

// alwaysDown answers every HEAD with a transport failure (the throttle / 503 /
// dropped-connection case).
func alwaysDown() func(int) (minio.ObjectInfo, error) {
	return func(int) (minio.ObjectInfo, error) {
		return minio.ObjectInfo{}, errors.New("RequestError: dial tcp: connection reset by peer")
	}
}

type rig struct {
	t        *testing.T
	fake     *fakeS3
	stub     *statStub
	m        *Materializer
	prefix   string
	bucket   string
	dir      string
	rootfs   string
	sidecar  string
	tplID    string
	manifest string // manifest S3 key
}

func newRig(t *testing.T, tplID string) *rig {
	t.Helper()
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

	dir := t.TempDir()
	// Isolated chunk cache: forces the re-fetch cases to actually pull from
	// the fake endpoint (and keeps the test off /var/platinum).
	withChunkCache(t, filepath.Join(dir, "chunks"))

	prefix := "test-prefix"
	stub := &statStub{fn: alwaysETag("etag-current")}
	m := NewMaterializer(mc, fake.bucket, prefix)
	m.statObject = stub.stat

	return &rig{
		t:        t,
		fake:     fake,
		stub:     stub,
		m:        m,
		prefix:   prefix,
		bucket:   fake.bucket,
		dir:      dir,
		rootfs:   filepath.Join(dir, "rootfs.ext4"),
		sidecar:  filepath.Join(dir, "rootfs.ext4.manifest-etag"),
		tplID:    tplID,
		manifest: ManifestKey(prefix, tplID),
	}
}

// publish chunks `content` into the fake store and writes the manifest at the
// (stable) manifest key, exactly as ChunkAndUpload would. Calling it twice
// models a second snapshot generation overwriting the first.
func (r *rig) publish(content []byte) {
	r.publishAt(r.manifest, content)
}

func (r *rig) publishAt(manifestKey string, content []byte) string {
	r.t.Helper()
	man := &Manifest{
		Version:   ManifestVersion,
		ChunkSize: ChunkSize,
		TotalSize: int64(len(content)),
		HashAlgo:  "sha256",
	}
	for off := 0; off < len(content); off += ChunkSize {
		end := off + ChunkSize
		if end > len(content) {
			end = len(content)
		}
		blob := content[off:end]
		sum := sha256.Sum256(blob)
		sha := hex.EncodeToString(sum[:])
		man.Chunks = append(man.Chunks, sha)
		r.fake.put(path.Join(r.prefix, ChunkKeyPrefix, sha[:2], sha), blob)
	}
	man.ChunkCount = len(man.Chunks)
	if err := man.Validate(); err != nil {
		r.t.Fatalf("test manifest invalid: %v", err)
	}
	body, _, err := man.Encode()
	if err != nil {
		r.t.Fatalf("encode manifest: %v", err)
	}
	r.fake.put(manifestKey, body)
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// seedCache puts `content` on local disk as an already-materialized replica,
// with a sidecar recording the ETag it was materialized from.
func (r *rig) seedCache(content []byte, etag string) {
	r.t.Helper()
	if err := os.WriteFile(r.rootfs, content, 0o644); err != nil {
		r.t.Fatalf("seed rootfs: %v", err)
	}
	if etag == "" {
		_ = os.Remove(r.sidecar)
		return
	}
	if err := os.WriteFile(r.sidecar, []byte(etag), 0o644); err != nil {
		r.t.Fatalf("seed sidecar: %v", err)
	}
}

func (r *rig) materialize(size int64) error {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, size)
}

func (r *rig) manifestSHA() string {
	r.t.Helper()
	r.fake.mu.Lock()
	body := append([]byte(nil), r.fake.objs[r.manifest]...)
	r.fake.mu.Unlock()
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

func (r *rig) materializePinned(size int64, manifestSHA string) error {
	r.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return r.m.MaterializePinnedFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, size, manifestSHA)
}

func (r *rig) rootfsBytes() []byte {
	r.t.Helper()
	b, err := os.ReadFile(r.rootfs)
	if err != nil {
		r.t.Fatalf("read rootfs: %v", err)
	}
	return b
}

func (r *rig) assertRootfs(want []byte, label string) {
	r.t.Helper()
	got := r.rootfsBytes()
	if len(got) != len(want) {
		r.t.Fatalf("%s: rootfs is %d bytes, want %d", label, len(got), len(want))
	}
	for i := range want {
		if got[i] != want[i] {
			r.t.Fatalf("%s: rootfs differs from %s at byte %d (got %#x want %#x)", label, label, i, got[i], want[i])
		}
	}
}

// generation builds deterministic content of a fixed size, tagged by a byte so
// two generations are the SAME LENGTH but share no bytes. Same length is the
// point: on the resume path the size gate discriminates nothing.
func generation(tag byte, size int) []byte {
	b := make([]byte, size)
	for i := range b {
		b[i] = tag ^ byte(i*7) ^ byte(i>>8)
	}
	return b
}

// genSize spans two chunks (one full 1 MiB + a short tail) so the assembly
// path, the tail-chunk math and the sidecar all run for real.
const genSize = ChunkSize + 4096

// Baseline: the manifest is provably unchanged, so the warm replica is used
// and nothing is pulled from S3.
func TestMaterializeFreshETagUsesLocalCache(t *testing.T) {
	r := newRig(t, "tpl-fresh")
	gen1 := generation(0x11, genSize)
	r.publish(gen1)
	r.seedCache(gen1, "etag-current")
	r.stub.fn = alwaysETag("etag-current")

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen1, "gen1")
	if n := r.fake.getCount(); n != 0 {
		t.Errorf("matching ETag should not fetch anything, got %d GETs", n)
	}
	if n := r.stub.count(); n != 1 {
		t.Errorf("a HEAD that succeeds first try should be the only HEAD, got %d", n)
	}
}

// The manifest was overwritten (new snapshot generation): the cached bytes must
// be replaced by the current ones.
func TestMaterializeChangedETagRefetches(t *testing.T) {
	r := newRig(t, "tpl-changed")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2) // S3 now holds generation 2 under the same key
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = alwaysETag("etag-gen2")

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2")
	if n := r.fake.getCount(); n == 0 {
		t.Errorf("a changed ETag must actually re-fetch; no GETs were issued")
	}
	side, err := os.ReadFile(r.sidecar)
	if err != nil {
		t.Fatalf("sidecar after re-materialize: %v", err)
	}
	if want := r.fake.etagOf(r.manifest); string(side) != want {
		t.Errorf("sidecar = %q, want %q, the ETag of the GET just materialized from", side, want)
	}
}

// The manifest is overwritten while a materialize runs: its GET returned the
// old generation, and a HEAD now sees the new one. The sidecar must name the
// bytes on disk (the GET's ETag), so the next call refetches. Recording the
// HEAD's ETag labelled the old bytes fresh for good on unpinned paths.
func TestMaterializeOverwriteDuringFetchIsNotLabelledFresh(t *testing.T) {
	r := newRig(t, "tpl-overwritten")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen1)
	got := r.fake.etagOf(r.manifest)
	r.stub.fn = alwaysETag("etag-overwritten") // what any HEAD sees from now on

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen1, "gen1")
	side, err := os.ReadFile(r.sidecar)
	if err != nil {
		t.Fatalf("sidecar: %v", err)
	}
	if string(side) != got {
		t.Fatalf("sidecar = %q, want %q: the ETag of the bytes fetched, not of a later HEAD", side, got)
	}

	r.publish(gen2) // the overwrite, now visible to the GET too
	if err := r.materialize(genSize); err != nil {
		t.Fatalf("second materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2 (the old bytes were trusted as fresh)")
}

func TestMaterializePinnedRejectsSameETagCacheWithoutMatchingManifestIdentity(t *testing.T) {
	r := newRig(t, "tpl-pinned-cache")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	wantManifestSHA := r.manifestSHA()
	r.seedCache(gen1, "etag-current")
	r.stub.fn = alwaysETag("etag-current")
	if err := os.WriteFile(r.rootfs+".manifest-sha256", []byte(strings.Repeat("0", 64)), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := r.materializePinned(genSize, wantManifestSHA); err != nil {
		t.Fatalf("materialize pinned: %v", err)
	}
	r.assertRootfs(gen2, "descriptor generation")
	if n := r.fake.getCount(); n == 0 {
		t.Fatal("matching ETag with the wrong manifest SHA sidecar was incorrectly trusted")
	}
	identity, err := os.ReadFile(r.rootfs + ".manifest-sha256")
	if err != nil || string(identity) != wantManifestSHA {
		t.Fatalf("manifest identity sidecar = %q err=%v, want %s", identity, err, wantManifestSHA)
	}
}

func TestMaterializePinnedRejectsOverwrittenManifestAndPreservesLocalBytes(t *testing.T) {
	r := newRig(t, "tpl-pinned-overwrite")
	local := generation(0x11, genSize)
	remote := generation(0x22, genSize)
	r.publish(remote)
	r.seedCache(local, "etag-old")
	r.stub.fn = alwaysETag("etag-new")

	err := r.materializePinned(genSize, strings.Repeat("a", 64))
	if err == nil || !strings.Contains(err.Error(), "manifest sha256 mismatch") {
		t.Fatalf("expected pinned manifest mismatch, got %v", err)
	}
	r.assertRootfs(local, "preserved local generation")
}

func TestMaterializePinnedSerializesDifferentGenerationsByDestination(t *testing.T) {
	r := newRig(t, "sbx-generation-race")
	gen1 := generation(0x31, genSize)
	gen2 := generation(0x42, genSize)
	key1 := "test-prefix/vms/sbx-generation-race/generations/one/rootfs.manifest"
	key2 := "test-prefix/vms/sbx-generation-race/generations/two/rootfs.manifest"
	sha1 := r.publishAt(key1, gen1)
	sha2 := r.publishAt(key2, gen2)
	r.fake.delay = 200 * time.Millisecond

	errCh := make(chan error, 2)
	go func() {
		errCh <- r.m.MaterializePinnedFrom(context.Background(), r.bucket, "generation-one", key1, r.rootfs, genSize, sha1)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for {
		r.m.mu.Lock()
		_, active := r.m.inflight[r.rootfs]
		r.m.mu.Unlock()
		if active {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first generation never entered publication flight")
		}
		time.Sleep(time.Millisecond)
	}
	go func() {
		errCh <- r.m.MaterializePinnedFrom(context.Background(), r.bucket, "generation-two", key2, r.rootfs, genSize, sha2)
	}()
	time.Sleep(50 * time.Millisecond)
	r.m.mu.Lock()
	inflight := len(r.m.inflight)
	r.m.mu.Unlock()
	if inflight != 1 {
		t.Fatalf("different generations created %d concurrent publishers for one destination, want 1", inflight)
	}
	for i := 0; i < 2; i++ {
		if err := <-errCh; err != nil {
			t.Fatalf("generation materialize %d: %v", i, err)
		}
	}
	r.assertRootfs(gen2, "second queued generation")
}

// THE REGRESSION. Freshness could not be established, so the cached replica is
// unverifiable and must not be trusted: re-fetch. Before the fix this returned
// nil with generation 1 still on disk, i.e. a silent rollback of everything
// written since the previous snapshot.
func TestMaterializeUnresolvedHeadRefetchesInsteadOfTrustingCache(t *testing.T) {
	r := newRig(t, "tpl-head-down")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = alwaysDown()

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2")
	if n := r.fake.getCount(); n == 0 {
		t.Errorf("unresolved freshness must re-fetch; no GETs were issued")
	}
	if n := r.stub.count(); n < manifestHeadTries {
		t.Errorf("HEAD attempted %d times, want at least manifestHeadTries=%d", n, manifestHeadTries)
	}
	// The old sidecar must not survive beside the new bytes: the only one
	// allowed is the ETag of the GET that fetched them.
	b, err := os.ReadFile(r.sidecar)
	if err == nil && string(b) != r.fake.etagOf(r.manifest) {
		t.Errorf("sidecar survived with %q; a stale ETag next to fresh bytes is how a false 'fresh' gets manufactured", b)
	}
}

// A blip, not an outage: the HEAD fails then succeeds within the retry budget
// and proves the manifest unchanged. The cached replica is used and no
// multi-GB re-download happens.
func TestMaterializeHeadRetrySucceedsAndKeepsCache(t *testing.T) {
	r := newRig(t, "tpl-head-blip")
	gen1 := generation(0x11, genSize)
	r.publish(gen1)
	r.seedCache(gen1, "etag-current")
	r.stub.fn = func(call int) (minio.ObjectInfo, error) {
		if call < manifestHeadTries {
			return minio.ObjectInfo{}, errors.New("SlowDown: please reduce your request rate")
		}
		return minio.ObjectInfo{ETag: "etag-current"}, nil
	}

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen1, "gen1")
	if n := r.fake.getCount(); n != 0 {
		t.Errorf("a recovered HEAD proving the manifest unchanged must not re-fetch, got %d GETs", n)
	}
	if n := r.stub.count(); n != manifestHeadTries {
		t.Errorf("HEAD called %d times, want exactly %d (retry, then stop)", n, manifestHeadTries)
	}
}

// One attempt past the budget is still an outage: exhausting the retries must
// not be mistaken for "unchanged".
func TestMaterializeHeadRecoveryTooLateStillRefetches(t *testing.T) {
	r := newRig(t, "tpl-head-late")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = func(call int) (minio.ObjectInfo, error) {
		if call <= manifestHeadTries {
			return minio.ObjectInfo{}, errors.New("SlowDown: please reduce your request rate")
		}
		// Recovers only after the freshness check gave up, in time for the
		// post-materialize sidecar write.
		return minio.ObjectInfo{ETag: "etag-gen2"}, nil
	}

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2")
	side, err := os.ReadFile(r.sidecar)
	if err != nil {
		t.Fatalf("sidecar after re-materialize: %v", err)
	}
	if want := r.fake.etagOf(r.manifest); string(side) != want {
		t.Errorf("sidecar = %q, want %q, the ETag of the GET just materialized from", side, want)
	}
}

// A 200 that carries no ETag identifies nothing, so it cannot prove the cached
// copy current — same fail-closed treatment as a failed HEAD.
func TestMaterializeEmptyETagIsNotFreshness(t *testing.T) {
	r := newRig(t, "tpl-no-etag")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = alwaysETag("")

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2")
}

// No sidecar at all (materialized by a build predating it, or dropped by the
// branch above) cannot match anything, even against a perfectly healthy HEAD.
func TestMaterializeMissingSidecarRefetches(t *testing.T) {
	r := newRig(t, "tpl-no-sidecar")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	r.seedCache(gen1, "")
	r.stub.fn = alwaysETag("etag-gen2")

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen2, "gen2")
}

// Failing closed must not also destroy the cache: when the re-fetch fails too
// (the same outage), the local copy is left intact for the next attempt, which
// re-runs the freshness check rather than using it blind.
func TestMaterializeUnresolvedHeadKeepsLocalCopyWhenRefetchFails(t *testing.T) {
	r := newRig(t, "tpl-total-outage")
	gen1 := generation(0x11, genSize)
	r.publish(gen1)
	r.fake.del(r.manifest) // manifest unreachable as well
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = alwaysDown()

	err := r.materialize(genSize)
	if err == nil {
		t.Fatal("materialize must fail loudly when freshness is unknown and the re-fetch fails")
	}
	if !strings.Contains(err.Error(), "manifest") {
		t.Errorf("error should name the manifest fetch, got: %v", err)
	}
	r.assertRootfs(gen1, "gen1")
	side, rerr := os.ReadFile(r.sidecar)
	if rerr != nil || string(side) != "etag-gen1" {
		t.Errorf("sidecar should be untouched by a failed re-fetch, got %q (err %v)", side, rerr)
	}
	// And the .tmp scratch file must not be left behind.
	if _, serr := os.Stat(r.rootfs + ".tmp"); serr == nil {
		t.Error("a failed materialize left a .tmp file behind")
	}
}

// Concurrent resumes of the same object collapse into one materialize, and the
// follower must observe the SAME fail-closed outcome as the leader rather than
// racing ahead on the stale replica it can still see on disk.
func TestMaterializeConcurrentCallersShareTheFailClosedRefetch(t *testing.T) {
	r := newRig(t, "tpl-concurrent")
	gen1 := generation(0x11, genSize)
	gen2 := generation(0x22, genSize)
	r.publish(gen2)
	r.seedCache(gen1, "etag-gen1")
	r.stub.fn = alwaysDown()

	const callers = 4
	var wg sync.WaitGroup
	errs := make([]error, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			errs[idx] = r.m.MaterializeFrom(ctx, r.bucket, r.tplID, r.manifest, r.rootfs, genSize)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("caller %d: %v", i, err)
		}
	}
	r.assertRootfs(gen2, "gen2")
}

// Guards the argument the fail-closed choice rests on: when the manifest really
// is unchanged and this host already holds the chunks, the "expensive" re-fetch
// costs one manifest GET and zero chunk GETs. That is what makes re-fetching an
// acceptable response to a HEAD we could not complete.
func TestMaterializeRefetchReusesLocalChunkCache(t *testing.T) {
	r := newRig(t, "tpl-warm-chunks")
	gen1 := generation(0x11, genSize)
	r.publish(gen1)
	r.seedCache(gen1, "etag-gen1")
	// Prime the chunk cache the way a previous materialize on this host would
	// have left it.
	for off := 0; off < len(gen1); off += ChunkSize {
		end := off + ChunkSize
		if end > len(gen1) {
			end = len(gen1)
		}
		blob := gen1[off:end]
		sum := sha256.Sum256(blob)
		primeLocalCache(hex.EncodeToString(sum[:]), blob)
	}
	r.stub.fn = alwaysDown()

	if err := r.materialize(genSize); err != nil {
		t.Fatalf("materialize: %v", err)
	}
	r.assertRootfs(gen1, "gen1")
	if n := r.fake.getCount(); n != 1 {
		t.Errorf("warm-chunk re-materialize issued %d GETs, want exactly 1 (the manifest)", n)
	}
}

// decodeAwsChunked strips the streaming-signature framing minio-go wraps a PUT
// body in, so this fake stores what S3 would store: the payload.
//
// THE FLAKE THIS FIXES. Over plain HTTP with a known content length, minio-go
// signs the body with `STREAMING-AWS4-HMAC-SHA256-PAYLOAD`, which interleaves
// per-chunk headers of the form "<hex-len>;chunk-signature=<64 hex>\r\n" — 1,526
// extra bytes on a 1 MiB chunk here. Storing that verbatim meant an object's
// recorded bytes depended on WHEN it was uploaded, because each signature is
// derived from the request timestamp and the preceding signature. Two PUTs of
// byte-identical content therefore compared equal only while both landed inside
// the same second, and differed across a second boundary — an ETag assertion
// that passed locally, passed on the PR, and failed on main.
//
// Any test that seeds objects directly was unaffected, which is why this sat
// unnoticed: only a test that PUTs the same content twice through the real
// uploader and compares the results can see it.
func decodeAwsChunked(r *http.Request, body []byte) []byte {
	if !strings.Contains(r.Header.Get("Content-Encoding"), "aws-chunked") &&
		!strings.HasPrefix(r.Header.Get("X-Amz-Content-Sha256"), "STREAMING-") {
		return body
	}
	out := make([]byte, 0, len(body))
	for {
		nl := bytes.Index(body, []byte("\r\n"))
		if nl < 0 {
			break
		}
		header := body[:nl]
		if semi := bytes.IndexByte(header, ';'); semi >= 0 {
			header = header[:semi]
		}
		n, err := strconv.ParseInt(string(header), 16, 64)
		if err != nil || n < 0 || int64(len(body)) < int64(nl)+2+n {
			break
		}
		if n == 0 { // terminating chunk
			break
		}
		out = append(out, body[nl+2:int64(nl)+2+n]...)
		body = body[int64(nl)+2+n:]
		body = bytes.TrimPrefix(body, []byte("\r\n"))
	}
	return out
}
