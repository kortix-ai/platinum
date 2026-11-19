package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
	"github.com/minio/minio-go/v7/pkg/credentials"
)

type producerFillRecorder struct {
	store   *fakeS3
	prefix  string
	entered chan struct{}
	release chan struct{}
	once    sync.Once
	mu      sync.Mutex
	shas    []string
	err     error
}

func (r *producerFillRecorder) PutProducer(ctx context.Context, sha string, encoded []byte) error {
	if !r.store.has(ChunkKey(r.prefix, sha)) {
		return errors.New("producer fill ran before S3 became authoritative")
	}
	decoded, err := DecodeVerifyEncodedChunk(sha, encoded)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(decoded)
	if hex.EncodeToString(sum[:]) != sha {
		return errors.New("producer fill body did not match its SHA")
	}
	r.mu.Lock()
	r.shas = append(r.shas, sha)
	r.mu.Unlock()
	if r.entered != nil {
		r.once.Do(func() { close(r.entered) })
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-r.release:
		}
	}
	return r.err
}

func (r *producerFillRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.shas)
}

func (r *producerFillRecorder) offered() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.shas...)
}

// oneChunkFile writes a single-chunk source whose content — and therefore whose
// SHA — is a function of one byte, so a test can say "the same chunk" or "a
// chunk nothing has seen" without carrying hashes around.
func oneChunkFile(t *testing.T, path string, fill byte) string {
	t.Helper()
	return chunkFile(t, path, fill)
}

func chunkFile(t *testing.T, path string, fills ...byte) string {
	t.Helper()
	buf := make([]byte, 0, len(fills)*ChunkSize)
	for _, fill := range fills {
		chunk := make([]byte, ChunkSize)
		for i := range chunk {
			chunk[i] = fill
		}
		buf = append(buf, chunk...)
	}
	if err := os.WriteFile(path, buf, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// seedChunk publishes one chunk through the real uploader so the fake store
// holds exactly what a first upload would have left behind, and returns its sha.
func seedChunk(t *testing.T, uploader *fakeUploader, path string) string {
	t.Helper()
	m, err := ChunkAndUpload(context.Background(), uploader, path, "seed", UploadOptions{})
	if err != nil {
		t.Fatalf("seed upload: %v", err)
	}
	if len(m.Chunks) != 1 {
		t.Fatalf("seed produced %d chunks, want 1", len(m.Chunks))
	}
	return m.Chunks[0]
}

func newUploadTestStore(t *testing.T) (*fakeS3, *fakeUploader) {
	t.Helper()
	store := &fakeS3{bucket: "upload-test", objs: map[string][]byte{}}
	server := httptest.NewServer(store)
	t.Cleanup(server.Close)
	u, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	mc, err := minio.New(u.Host, &minio.Options{
		Creds:        credentials.NewStaticV4("test", "testtest", ""),
		Secure:       false,
		Region:       "us-east-1",
		BucketLookup: minio.BucketLookupPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	return store, &fakeUploader{mc: mc, bucket: store.bucket, prefix: "producer-test"}
}

func requireUploadPrimersComplete(t *testing.T, manifest *Manifest) {
	t.Helper()
	for _, sha := range manifest.Chunks {
		if _, err := os.Stat(LocalChunkPath(sha)); err != nil {
			t.Fatalf("ChunkAndUpload returned before local cache primer %s completed: %v", sha, err)
		}
	}
}

func TestChunkUploadDeduplicatesRepeatedSHAWork(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	logs := captureLog(t)
	store, uploader := newUploadTestStore(t)
	const chunks = 8
	source := chunkFile(t, filepath.Join(t.TempDir(), "repeated.ext4"),
		0, 0, 0, 0, 0, 0, 0, 0)

	first, err := ChunkAndUpload(context.Background(), uploader, source, "first", UploadOptions{
		Parallelism: chunks,
	})
	if err != nil {
		t.Fatalf("first upload: %v", err)
	}
	if got := store.headCount(); got != 1 {
		t.Fatalf("first upload HEADs = %d, want exactly 1", got)
	}
	if got := store.putCount(); got > 2 {
		t.Fatalf("first upload PUTs = %d, want at most 2 (one chunk and one manifest)", got)
	}
	if got := len(first.Chunks); got != chunks {
		t.Fatalf("first manifest positions = %d, want %d", got, chunks)
	}
	for i, sha := range first.Chunks {
		if sha != first.Chunks[0] {
			t.Fatalf("first manifest position %d = %s, want repeated SHA %s", i, sha, first.Chunks[0])
		}
	}
	if !store.has(ChunkKey(uploader.prefix, first.Chunks[0])) {
		t.Fatal("first upload published a manifest without storing its repeated chunk")
	}
	// The skipped repeats are only visible in the summary line; pin that they surface.
	if !strings.Contains(logs.String(), "dup_skipped=7 ") {
		t.Fatalf("summary line does not report the 7 skipped repeats:\n%s", logs.String())
	}

	headsBefore := store.headCount()
	putsBefore := store.putCount()
	second, err := ChunkAndUpload(context.Background(), uploader, source, "second", UploadOptions{
		Parallelism: chunks,
	})
	if err != nil {
		t.Fatalf("second upload: %v", err)
	}
	// The first upload PUT the chunk moments ago, so this host knows it is
	// live and young: no HEAD at all (see knownChunks).
	if got := store.headCount() - headsBefore; got != 0 {
		t.Fatalf("second upload HEADs = %d, want 0", got)
	}
	if got := store.putCount() - putsBefore; got != 1 {
		t.Fatalf("second upload PUTs = %d, want exactly 1 (manifest only)", got)
	}
	if got := len(second.Chunks); got != chunks {
		t.Fatalf("second manifest positions = %d, want %d", got, chunks)
	}
	for i, sha := range second.Chunks {
		if sha != first.Chunks[0] {
			t.Fatalf("second manifest position %d = %s, want repeated SHA %s", i, sha, first.Chunks[0])
		}
	}
}

func TestChunkUploadFillsProducerCacheAfterS3AndBeforeManifest(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	source := append(make([]byte, ChunkSize), make([]byte, ChunkSize)...)
	for i := range source {
		source[i] = byte((i / ChunkSize) + 1)
	}
	localPath := filepath.Join(t.TempDir(), "source.ext4")
	if err := os.WriteFile(localPath, source, 0o600); err != nil {
		t.Fatal(err)
	}

	recorder := &producerFillRecorder{
		store: store, prefix: uploader.prefix,
		entered: make(chan struct{}), release: make(chan struct{}),
	}
	type result struct {
		manifest *Manifest
		err      error
	}
	done := make(chan result, 1)
	go func() {
		manifest, err := ChunkAndUpload(context.Background(), uploader, localPath, "fresh-snapshot", UploadOptions{
			Parallelism: 2, ProducerEncodedChunkCache: recorder,
		})
		done <- result{manifest: manifest, err: err}
	}()

	select {
	case <-recorder.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("producer fill did not start")
	}
	if store.has(ManifestKey(uploader.prefix, "fresh-snapshot")) {
		t.Fatal("manifest was published before producer fills completed")
	}
	close(recorder.release)
	res := <-done
	if res.err != nil {
		t.Fatal(res.err)
	}
	if res.manifest.ChunkCount != 2 || recorder.count() != 2 {
		t.Fatalf("chunks=%d producer fills=%d, want 2/2", res.manifest.ChunkCount, recorder.count())
	}
	if !store.has(ManifestKey(uploader.prefix, "fresh-snapshot")) {
		t.Fatal("authoritative manifest was not published")
	}
	requireUploadPrimersComplete(t, res.manifest)
}

func TestChunkUploadProducerFillFailureFailsOpen(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	localPath := oneChunkFile(t, filepath.Join(t.TempDir(), "source.ext4"), 0x5a)

	failing := &producerFillRecorder{store: store, prefix: uploader.prefix, err: errors.New("cache unavailable")}
	manifest, err := ChunkAndUpload(context.Background(), uploader, localPath, "fail-open", UploadOptions{
		ProducerEncodedChunkCache: failing,
	})
	if err != nil {
		t.Fatalf("optional producer fill failed authoritative upload: %v", err)
	}
	if failing.count() != 1 {
		t.Fatalf("new chunk producer fills=%d, want one attempt", failing.count())
	}
	requireUploadPrimersComplete(t, manifest)
	if !store.has(ManifestKey(uploader.prefix, "fail-open")) {
		t.Fatal("a failed L2 offer stopped the authoritative manifest")
	}
}

// The defect: an upload offered EVERY chunk to L2, including the ones a HEAD had
// just proven S3 already holds. Those were pushed to L2 by whichever upload
// created them; re-offering them on every later snapshot is work whose expected
// value is nearly zero. Measured on the production node over 120 s: 1,051 PUTs
// offered, 218 refused, 833 accepted, and only 125 of those created an entry —
// ~88% of everything offered was redundant, and the refusals it manufactured
// landed on the writes that did carry new content.
//
// Only the second half of this test is new behaviour. The first half is the half
// that must not regress: fresh content still reaches L2 before the manifest, so
// the first consumer of a new snapshot still hits the region rather than S3.
func TestDedupHitIsNotOfferedToTheProducerCacheWhileNewContentIs(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	dir := t.TempDir()

	seeded := seedChunk(t, uploader, oneChunkFile(t, filepath.Join(dir, "seed.ext4"), 0x11))
	putsAfterSeed := store.putCount()

	recorder := &producerFillRecorder{store: store, prefix: uploader.prefix}
	derived := chunkFile(t, filepath.Join(dir, "derived.ext4"), 0x11, 0x22)
	manifest, err := ChunkAndUpload(context.Background(), uploader, derived, "derived", UploadOptions{
		Parallelism: 2, ProducerEncodedChunkCache: recorder,
	})
	if err != nil {
		t.Fatal(err)
	}
	requireUploadPrimersComplete(t, manifest)
	if manifest.Chunks[0] != seeded {
		t.Fatalf("first chunk %s did not dedup onto the seeded %s; the fixture is wrong", manifest.Chunks[0], seeded)
	}
	offered := recorder.offered()
	if len(offered) != 1 || offered[0] != manifest.Chunks[1] {
		t.Fatalf("L2 was offered %v, want only the new chunk %s. Offering the dedup hit %s again is the "+
			"write amplification: S3 already holds it, so an earlier upload already published it to L2",
			offered, manifest.Chunks[1], seeded)
	}
	if added := store.putCount() - putsAfterSeed; added != 2 {
		t.Fatalf("derived upload added %d S3 PUTs, want 2 (the new chunk + its manifest)", added)
	}
}

// The refresh is S3-side garbage-collection safety and has nothing to do with
// L2. Dropping the dedup-branch offer must not take it with it.
func TestStaleDedupHitStillRefreshesLastModifiedWithoutOfferingToL2(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	dir := t.TempDir()
	source := oneChunkFile(t, filepath.Join(dir, "seed.ext4"), 0x31)
	sha := seedChunk(t, uploader, source)
	key := ChunkKey(uploader.prefix, sha)
	store.setMTime(key, time.Now().Add(-72*time.Hour)) // past the sweep's 48 h cutoff
	elapseKnownChunks(t, 72*time.Hour)
	putsAfterSeed := store.putCount()

	recorder := &producerFillRecorder{store: store, prefix: uploader.prefix}
	if _, err := ChunkAndUpload(context.Background(), uploader, source, "dedup-old", UploadOptions{
		ProducerEncodedChunkCache: recorder,
	}); err != nil {
		t.Fatal(err)
	}
	if n := store.copyCount(); n != 1 {
		t.Fatalf("server-side copies=%d, want 1 — the reference is invisible to the sweep again", n)
	}
	if age := time.Since(store.mtime(key)); age > time.Minute {
		t.Fatalf("chunk mtime is still %s old; the refresh did not move it", age)
	}
	if recorder.count() != 0 {
		t.Fatalf("a refreshed dedup hit was offered to L2 %d times", recorder.count())
	}
	if added := store.putCount() - putsAfterSeed; added != 1 {
		t.Fatalf("refreshing dedup upload added %d S3 PUTs, want 1 (its manifest)", added)
	}
}

// The one dedup hit that DOES reach L2, and the reason the offer moved to the
// PUT path rather than disappearing: when the refresh 404s, the sweep took the
// object between the HEAD and the copy, and the writer re-PUTs the bytes it is
// still holding. That re-PUT creates the object, so it publishes to L2 on
// exactly the same terms as any other freshly created chunk.
func TestTheRefreshSelfHealRePutsTheChunkAndOffersItToL2(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)
	dir := t.TempDir()
	source := oneChunkFile(t, filepath.Join(dir, "seed.ext4"), 0x47)
	sha := seedChunk(t, uploader, source)
	key := ChunkKey(uploader.prefix, sha)
	store.setMTime(key, time.Now().Add(-72*time.Hour))
	elapseKnownChunks(t, 72*time.Hour)
	putsAfterSeed := store.putCount()
	store.beforeCopy = func(srcKey string) {
		if srcKey == key {
			store.del(key) // the sweep, landing in the gap
		}
	}

	recorder := &producerFillRecorder{store: store, prefix: uploader.prefix}
	if _, err := ChunkAndUpload(context.Background(), uploader, source, "dedup-raced", UploadOptions{
		ProducerEncodedChunkCache: recorder,
	}); err != nil {
		t.Fatal(err)
	}
	if n := store.copyCount(); n != 0 {
		t.Fatalf("copies=%d, want 0 — the source was gone", n)
	}
	if added := store.putCount() - putsAfterSeed; added != 2 {
		t.Fatalf("raced dedup upload added %d S3 PUTs, want 2 (chunk + manifest); the self-heal is gone", added)
	}
	if !store.has(key) {
		t.Fatal("no live copy under chunks/ after the raced upload")
	}
	if offered := recorder.offered(); len(offered) != 1 || offered[0] != sha {
		t.Fatalf("L2 was offered %v, want the republished chunk %s", offered, sha)
	}
}

// The local chunk cache is this host's own L1, not L2. It is what stops a
// migration that lands back on the upload host from re-pulling bytes this host
// produced, and it stays on the dedup branch.
func TestDedupHitStillPrimesTheLocalChunkCache(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "seed-chunks"))
	store, uploader := newUploadTestStore(t)
	dir := t.TempDir()
	source := oneChunkFile(t, filepath.Join(dir, "seed.ext4"), 0x63)
	sha := seedChunk(t, uploader, source)

	// A cold L1 for the second upload, so the primer has to do real work rather
	// than hit primeLocalCache's already-cached fast skip.
	cold := filepath.Join(t.TempDir(), "cold-chunks")
	withChunkCache(t, cold)
	if _, err := os.Stat(LocalChunkPath(sha)); err == nil {
		t.Fatal("the second upload started with a warm local cache; the assertion below proves nothing")
	}

	recorder := &producerFillRecorder{store: store, prefix: uploader.prefix}
	manifest, err := ChunkAndUpload(context.Background(), uploader, source, "dedup-l1", UploadOptions{
		ProducerEncodedChunkCache: recorder,
	})
	if err != nil {
		t.Fatal(err)
	}
	requireUploadPrimersComplete(t, manifest)
	if !strings.HasPrefix(LocalChunkPath(sha), cold) {
		t.Fatalf("local chunk path %s is not under the cold cache dir %s", LocalChunkPath(sha), cold)
	}
	if recorder.count() != 0 {
		t.Fatalf("dedup hit offered to L2 %d times while priming L1", recorder.count())
	}
}
