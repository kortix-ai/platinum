package cas

// A dedup hit is a reference, and until this fix it left no trace.
//
// ChunkAndUpload decides not to upload by HEADing chunks/<sha>. The control-plane
// sweep decides a chunk is garbage by LISTing chunks/ and taking everything whose
// LastModified is older than 48 h. A HEAD does not move LastModified. So the
// writer's reference — the one thing that makes the chunk NOT garbage — was
// invisible to the only signal the sweep reads, and every night's 4-9 h sweep
// (175k-366k chunks moved) was a window in which a build could HEAD-hit a chunk
// already classified, skip its upload, and publish a manifest owning nothing.
//
// The old comments called this "safe to race" because the writer would
// "HEAD-miss and re-upload". Measured on the prod bucket 2026-08-19: of 27,875
// quarantined-but-still-referenced SHAs, 27,866 had NO live copy under chunks/.
// The rescue reached 9 of them — 0.03%. 822 of 1,642 template manifests (50%)
// reference at least one quarantined chunk, i.e. half of prod's templates boot
// today only because Materializer.fetchChunk looks in the trash.
//
// Reproduced end to end on the dev host against the real bucket: seed a template
// (new=6), let a second build dedup onto it (chunks=6 new=0 — a manifest owning
// nothing), run the real COPY+verify+DELETE sweep, materialize → 6x "served from
// quarantine". Delete the trash copies and the same materialize fails with
// NoSuchKey.
//
// These tests pin the writer half: a dedup hit RECORDS itself, and when the
// record cannot be made because the object already went, the writer PUTs the
// bytes it is holding instead of publishing a manifest that owns nothing.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/minio/minio-go/v7"
)

// refreshRig seeds one chunk into the fake store the way a real first upload
// would, and hands back everything a second (deduping) upload is measured
// against. Going through ChunkAndUpload rather than store.put() is deliberate:
// the seeded object then carries whatever wire encoding this build produces, so
// the test cannot accidentally pass by comparing against bytes no producer
// writes.
type refreshRig struct {
	t         *testing.T
	store     *fakeS3
	uploader  *fakeUploader
	localPath string
	sha       string
	chunkKey  string
	etag      string
	putsAfter int
}

func newRefreshRig(t *testing.T) *refreshRig {
	t.Helper()
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	store, uploader := newUploadTestStore(t)

	source := make([]byte, ChunkSize)
	for i := range source {
		source[i] = byte(i*31 + 7)
	}
	localPath := filepath.Join(t.TempDir(), "source.ext4")
	if err := os.WriteFile(localPath, source, 0o600); err != nil {
		t.Fatal(err)
	}

	first, err := ChunkAndUpload(context.Background(), uploader, localPath, "seed", UploadOptions{})
	if err != nil {
		t.Fatalf("seed upload: %v", err)
	}
	if len(first.Chunks) != 1 {
		t.Fatalf("seed produced %d chunks, want 1", len(first.Chunks))
	}
	sha := first.Chunks[0]
	key := ChunkKey(uploader.prefix, sha)
	if !store.has(key) {
		t.Fatalf("seed upload did not publish %s", key)
	}
	return &refreshRig{
		t: t, store: store, uploader: uploader, localPath: localPath,
		sha: sha, chunkKey: key, etag: store.etagOf(key), putsAfter: store.putCount(),
	}
}

// age backdates the seeded chunk, which is the only way to express "the sweep
// could already be interested in this object".
func (r *refreshRig) age(d time.Duration) {
	r.t.Helper()
	r.store.setMTime(r.chunkKey, time.Now().Add(-d))
	// The object only got older because time passed, and it passed for this
	// host's record of having written it too.
	elapseKnownChunks(r.t, d)
}

// dedupUpload runs the second upload — the one that HEAD-hits — and returns the
// PUTs it added. A dedup upload adds exactly one PUT (its own manifest); two
// means the chunk was re-sent.
func (r *refreshRig) dedupUpload(id string) int {
	r.t.Helper()
	before := r.store.putCount()
	m, err := ChunkAndUpload(context.Background(), r.uploader, r.localPath, id, UploadOptions{})
	if err != nil {
		r.t.Fatalf("dedup upload: %v", err)
	}
	if len(m.Chunks) != 1 || m.Chunks[0] != r.sha {
		r.t.Fatalf("dedup upload published %v, want the seeded sha %s", m.Chunks, r.sha)
	}
	return r.store.putCount() - before
}

// captureLog collects the package's log output for the duration of a test. The
// counters this fix adds live in exactly one place — the summary line — so a
// test that does not read it cannot tell whether they escape the process.
// syncLog is the captured log. log.Logger serialises its own writes, but not
// against the test reading what it captured: a goroutine an earlier test left
// running still logs into the global logger (materialize.go
// restoreFromQuarantine's async repair), and -race failed
// TestPutWithRetry_CancelledAttemptIsNotAFailure on bytes.Buffer.String vs
// bytes.Buffer.Write (Dev host roll 42081248154, 2026-11-05).
type syncLog struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncLog) Write(p []byte) (int, error) { s.mu.Lock(); defer s.mu.Unlock(); return s.b.Write(p) }
func (s *syncLog) String() string              { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }
func (s *syncLog) Reset()                      { s.mu.Lock(); defer s.mu.Unlock(); s.b.Reset() }

func captureLog(t *testing.T) *syncLog {
	t.Helper()
	buf := &syncLog{}
	prevOut := log.Writer()
	prevFlags := log.Flags()
	log.SetOutput(buf)
	log.SetFlags(0)
	t.Cleanup(func() {
		log.SetOutput(prevOut)
		log.SetFlags(prevFlags)
	})
	return buf
}

// A chunk old enough to be classifiable is touched, and touched CHEAPLY.
func TestDedupHitOnAnOldChunkRefreshesItWithoutReuploading(t *testing.T) {
	r := newRefreshRig(t)
	r.age(72 * time.Hour) // well past the 48 h the sweep classifies on
	logs := captureLog(t)

	added := r.dedupUpload("dedup-old")

	if n := r.store.copyCount(); n != 1 {
		t.Fatalf("server-side copies = %d, want exactly 1 — the reference is still invisible to the sweep", n)
	}
	if added != 1 {
		t.Fatalf("dedup upload added %d PUTs, want 1 (its manifest) — the refresh must not resend a megabyte", added)
	}
	// The point of the whole exercise: the object's age is now inside the
	// sweep's window instead of outside it.
	if age := time.Since(r.store.mtime(r.chunkKey)); age > time.Minute {
		t.Fatalf("chunk mtime is still %s old — the refresh did not move it, so the next LIST classifies a chunk this manifest depends on", age)
	}
	// LOAD-BEARING ACROSS PROCESSES: the control plane's quarantineChunk copies
	// a chunk, then refuses to delete the source unless the at-rest ETag equals
	// the one its copy returned. Chunks are single-part 1 MiB PUTs, so ETag is
	// the content MD5 and a metadata-replacing self-copy cannot change it. If it
	// could, this fix would start failing a guard in casGC.ts on chunks it never
	// went near.
	if got := r.store.etagOf(r.chunkKey); got != r.etag {
		t.Fatalf("refresh changed the ETag: %s -> %s. casGC's copy-vs-at-rest comparison now fails on refreshed chunks", r.etag, got)
	}
	if out := logs.String(); !strings.Contains(out, "refreshed=1") || !strings.Contains(out, "refresh_errs=0") {
		t.Fatalf("the summary line does not carry the refresh counters — there is no other place they survive:\n%s", out)
	}
}

// And a chunk too young to be classifiable is left alone, because refreshing it
// buys nothing and the cost is per distinct chunk per upload.
func TestDedupHitOnAYoungChunkDoesNotRefresh(t *testing.T) {
	r := newRefreshRig(t)
	r.age(time.Hour)
	before := r.store.mtime(r.chunkKey)

	added := r.dedupUpload("dedup-young")

	if n := r.store.copyCount(); n != 0 {
		t.Fatalf("server-side copies = %d, want 0 — a 1 h old chunk cannot be classified by any sweep starting in the next 24 h", n)
	}
	if added != 1 {
		t.Fatalf("dedup upload added %d PUTs, want 1 (its manifest)", added)
	}
	if got := r.store.mtime(r.chunkKey); !got.Equal(before) {
		t.Fatalf("a young chunk's mtime moved (%s -> %s); the 24 h gate is what keeps this to one copy per chunk per day fleet-wide", before, got)
	}
}

// THE RACE, as narrowly as it can be written: the sweep moves the object in the
// gap between the writer's HEAD and its refresh.
//
// This is the ordering the old comments assumed away. The HEAD hits, so the
// writer is already committed to dedup — and the chunk is gone by the time it
// tries to record the reference. The refresh 404ing is the ONLY moment the
// writer can learn that, and it is still holding the bytes. Falling through to
// the normal PUT is the self-heal the old comment claimed happened by accident.
// Publishing the manifest anyway is what produced 27,866 orphaned references.
func TestTheRaceBetweenTheHeadAndTheRefreshRepublishesTheChunk(t *testing.T) {
	r := newRefreshRig(t)
	r.age(72 * time.Hour)
	// The sweep, landing in the gap.
	r.store.beforeCopy = func(srcKey string) {
		if srcKey == r.chunkKey {
			r.store.del(r.chunkKey)
		}
	}

	added := r.dedupUpload("dedup-raced")

	if n := r.store.copyCount(); n != 0 {
		t.Fatalf("copies = %d, want 0 — the source was gone, the copy must not have succeeded", n)
	}
	if added != 2 {
		t.Fatalf("raced dedup upload added %d PUTs, want 2 (chunk + manifest). At %d the manifest was published "+
			"referencing a chunk that no longer exists under chunks/ — this is the bug", added, added)
	}
	if !r.store.has(r.chunkKey) {
		t.Fatal("no live copy under chunks/ after the raced upload: the published manifest owns nothing, and it " +
			"boots only until something reclaims chunks-trash/")
	}
	// Same content-addressed bytes, so the same ETag — the re-PUT restored the
	// object, it did not replace it with something else.
	if got := r.store.etagOf(r.chunkKey); got != r.etag {
		t.Fatalf("restored chunk ETag %s != original %s", got, r.etag)
	}
}

// A refresh that fails for any OTHER reason is a missed refresh and nothing
// more. The chunk is provably still there — the failure was ours, not its — so
// re-sending a megabyte would be pure waste, and failing the upload would turn a
// storage hiccup into a failed build. Today's behaviour (dedup and move on) is
// correct here; the control-plane guards and the reader's trash fallback still
// stand behind it.
func TestARefreshErrorNeitherFailsTheUploadNorResendsTheChunk(t *testing.T) {
	r := newRefreshRig(t)
	r.age(72 * time.Hour)
	r.store.copyStatus = 500
	// minio-go retries a 5xx up to MaxRetry times with backoff, which would make
	// this test spend seconds proving something about the retry library rather
	// than about this package. One attempt is enough to reach the branch.
	prevRetry := minio.MaxRetry
	minio.MaxRetry = 1
	t.Cleanup(func() { minio.MaxRetry = prevRetry })
	logs := captureLog(t)

	added := r.dedupUpload("dedup-refresh-500")

	if n := r.store.copyCount(); n != 0 {
		t.Fatalf("copies = %d, want 0 — the endpoint 500'd, nothing was copied", n)
	}
	if added != 1 {
		t.Fatalf("a failed refresh added %d PUTs, want 1 (manifest only). A 500 on a metadata copy is not "+
			"evidence the chunk is gone, and re-sending on it would resend the world during a storage blip", added)
	}
	if !r.store.has(r.chunkKey) {
		t.Fatal("the chunk vanished; the fake was supposed to fail the copy, not perform it")
	}
	if out := logs.String(); !strings.Contains(out, "refresh_errs=1") {
		t.Fatalf("a failed refresh was not counted — the number of references left invisible to the GC is "+
			"exactly what tells us whether this fix is working:\n%s", out)
	}
}

// PROD 2026-10-14. A chunk's metadata survived and its bytes did not: HEAD fine,
// every GET 0 bytes, and the self-copy refresh failed. Two builds holding the
// chunk's correct bytes deduped onto it anyway and published manifests no other
// host could materialize. A refresh that fails must not leave the manifest
// depending on bytes nobody has read back: the writer PUTs what it holds.
func TestAnUnreadableDedupHitIsUploadedAgain(t *testing.T) {
	r := newRefreshRig(t)
	r.age(72 * time.Hour)
	r.store.copyStatus = 500
	r.store.mu.Lock()
	r.store.unreadable = map[string]bool{r.chunkKey: true}
	r.store.mu.Unlock()
	prevRetry := minio.MaxRetry
	minio.MaxRetry = 1
	t.Cleanup(func() { minio.MaxRetry = prevRetry })
	logs := captureLog(t)

	added := r.dedupUpload("dedup-unreadable")

	if added != 2 {
		t.Fatalf("upload added %d PUTs, want 2 (the chunk and the manifest): a manifest now depends on a chunk "+
			"no host can read, while this upload held its bytes", added)
	}
	r.store.mu.Lock()
	still := r.store.unreadable[r.chunkKey]
	body := append([]byte(nil), r.store.objs[r.chunkKey]...)
	r.store.mu.Unlock()
	if still {
		t.Fatal("the chunk is still unreadable after the upload")
	}
	raw, err := decodeChunk(body)
	if err != nil {
		t.Fatalf("decode the re-uploaded chunk: %v", err)
	}
	if h := sha256.Sum256(raw); hex.EncodeToString(h[:]) != r.sha {
		t.Fatal("the re-uploaded chunk does not hash to its key")
	}
	if out := logs.String(); !strings.Contains(out, "refresh_errs=1") || !strings.Contains(out, "refresh_reuploads=1") {
		t.Fatalf("the re-upload was not counted:\n%s", out)
	}
}
