package cas

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
)

// --- IsZeroChunkSHA -----------------------------------------------------

func TestIsZeroChunkSHAMatchesTrueZeroChunk(t *testing.T) {
	for _, length := range []int{1, 512, ChunkSize / 2, ChunkSize - 1, ChunkSize} {
		buf := make([]byte, length) // zero-valued
		h := sha256.Sum256(buf)
		sha := hex.EncodeToString(h[:])
		if !IsZeroChunkSHA(sha, length) {
			t.Errorf("IsZeroChunkSHA(%s, %d) = false, want true for a genuine all-zero chunk", sha, length)
		}
	}
}

func TestIsZeroChunkSHARejectsWrongLength(t *testing.T) {
	// sha of an all-zero ChunkSize buffer, checked against a shorter
	// length. sha256 of an all-zero N-byte buffer differs for every
	// distinct N, so this must NOT match — a length-mishandled comparison
	// is exactly the corruption vector the hard guard exists to prevent.
	full := make([]byte, ChunkSize)
	h := sha256.Sum256(full)
	fullSha := hex.EncodeToString(h[:])

	shortLen := ChunkSize / 2
	if IsZeroChunkSHA(fullSha, shortLen) {
		t.Errorf("IsZeroChunkSHA matched the full-chunk zero-sha against length %d — length guard failed", shortLen)
	}

	shortBuf := make([]byte, shortLen)
	hs := sha256.Sum256(shortBuf)
	shortSha := hex.EncodeToString(hs[:])
	if IsZeroChunkSHA(shortSha, ChunkSize) {
		t.Errorf("IsZeroChunkSHA matched the short-chunk zero-sha against length %d — length guard failed", ChunkSize)
	}
}

func TestIsZeroChunkSHARejectsDegenerateLengths(t *testing.T) {
	full := make([]byte, ChunkSize)
	h := sha256.Sum256(full)
	fullSha := hex.EncodeToString(h[:])

	for _, length := range []int{0, -1, -1000, ChunkSize + 1, ChunkSize * 2} {
		if IsZeroChunkSHA(fullSha, length) {
			t.Errorf("IsZeroChunkSHA(_, %d) = true, want false (length outside (0, ChunkSize])", length)
		}
	}
}

func TestIsZeroChunkSHARejectsNonZeroContent(t *testing.T) {
	// A real (non-zero) chunk's sha must never match, regardless of length.
	real := make([]byte, ChunkSize)
	for i := range real {
		real[i] = 0x7A
	}
	h := sha256.Sum256(real)
	sha := hex.EncodeToString(h[:])
	if IsZeroChunkSHA(sha, ChunkSize) {
		t.Fatal("IsZeroChunkSHA matched a non-zero chunk's sha")
	}
}

// --- sparse materialization ---------------------------------------------

// buildMixedManifest constructs a 5-chunk manifest alternating zero and
// real content (zero, real, zero, real, zero-tail), pre-seeds m's local
// chunk cache with EVERY chunk's bytes — including the zero ones, so a
// zero-skip-disabled retry (which fetches every chunk for real) also
// never needs S3 — and returns the manifest alongside the sha256 of the
// full logical content computed independently (by literally hashing the
// same byte sequence the materialized file should contain), for use as
// the unconditional content-equality oracle.
func buildMixedManifest(t *testing.T, m *Materializer) (manifest *Manifest, expectedWholeSHA string, zeroChunkCount int, realBytesTotal int64) {
	t.Helper()

	chunkCount := 5
	totalSize := int64(ChunkSize)*4 + int64(ChunkSize)/2
	manifest = &Manifest{
		Version:    ManifestVersion,
		ChunkSize:  ChunkSize,
		TotalSize:  totalSize,
		ChunkCount: chunkCount,
		HashAlgo:   "sha256",
		Chunks:     make([]string, chunkCount),
	}

	isZeroIdx := map[int]bool{0: true, 2: true, 4: true}
	wholeHash := sha256.New()

	for i := 0; i < chunkCount; i++ {
		length := manifest.chunkSizeFor(i)
		var content []byte
		if isZeroIdx[i] {
			content = zeroChunkBuf[:length]
			zeroChunkCount++
		} else {
			content = make([]byte, length)
			for j := range content {
				content[j] = byte(0xA0 + i*j%17)
			}
			realBytesTotal += int64(length)
		}
		h := sha256.Sum256(content)
		sha := hex.EncodeToString(h[:])
		manifest.Chunks[i] = sha
		wholeHash.Write(content)

		// Seed the local cache for every chunk, zero ones included: a
		// zero-skip-disabled retry (materializeWithRetry's fallback)
		// fetches every chunk for real, and this manifest has no S3
		// client behind it, so the cache is the only source of truth.
		cachePath := m.localChunkPath(sha)
		if err := os.MkdirAll(filepath.Dir(cachePath), 0o755); err != nil {
			t.Fatalf("seed cache mkdir: %v", err)
		}
		if err := os.WriteFile(cachePath, content, 0o644); err != nil {
			t.Fatalf("seed cache write: %v", err)
		}
	}
	if err := manifest.Validate(); err != nil {
		t.Fatalf("manifest invalid: %v", err)
	}
	expectedWholeSHA = hex.EncodeToString(wholeHash.Sum(nil))
	return manifest, expectedWholeSHA, zeroChunkCount, realBytesTotal
}

func newTestMaterializer(t *testing.T) *Materializer {
	t.Helper()
	return &Materializer{
		parallel:     4,
		testChunkDir: t.TempDir(),
		inflight:     make(map[string]*materializeJob),
	}
}

func TestMaterializeSkipsZeroChunksAndStaysSparse(t *testing.T) {
	m := newTestMaterializer(t)
	manifest, expectedSHA, zeroCount, realBytes := buildMixedManifest(t, m)

	dir := t.TempDir()
	rootfsPath := filepath.Join(dir, "rootfs.ext4")

	stats, err := m.materializeAttempt(context.Background(), "tpl-sparse", rootfsPath, manifest, "", true)
	if err != nil {
		t.Fatalf("materializeAttempt: %v", err)
	}
	if int(stats.zeroSkip) != zeroCount {
		t.Errorf("zeroSkip=%d, want %d", stats.zeroSkip, zeroCount)
	}

	// Content equality: UNCONDITIONAL, no matter what the filesystem does
	// with sparseness.
	gotSHA, err := SHA256File(rootfsPath)
	if err != nil {
		t.Fatalf("SHA256File: %v", err)
	}
	if gotSHA != expectedSHA {
		t.Fatalf("materialized content mismatch:\n  got  =%s\n  want =%s", gotSHA, expectedSHA)
	}

	// Sparseness: probe-and-skip. Only meaningful on filesystems that
	// support sparse files at all; some CI/tmpfs configurations don't.
	assertSparseOrSkip(t, rootfsPath, manifest.TotalSize, realBytes)
}

func TestMaterializeAllZeroManifestFullySparse(t *testing.T) {
	m := newTestMaterializer(t)

	chunkCount := 3
	totalSize := int64(ChunkSize)*2 + int64(ChunkSize)/3
	manifest := &Manifest{
		Version:    ManifestVersion,
		ChunkSize:  ChunkSize,
		TotalSize:  totalSize,
		ChunkCount: chunkCount,
		HashAlgo:   "sha256",
		Chunks:     make([]string, chunkCount),
	}
	for i := 0; i < chunkCount; i++ {
		length := manifest.chunkSizeFor(i)
		h := sha256.Sum256(zeroChunkBuf[:length])
		manifest.Chunks[i] = hex.EncodeToString(h[:])
	}
	if err := manifest.Validate(); err != nil {
		t.Fatalf("manifest invalid: %v", err)
	}

	dir := t.TempDir()
	rootfsPath := filepath.Join(dir, "rootfs.ext4")

	// No cache seeding at all: every chunk should be zero-skipped, so
	// fetchChunk (and thus m.mc) is never touched.
	stats, err := m.materializeAttempt(context.Background(), "tpl-all-zero", rootfsPath, manifest, "", true)
	if err != nil {
		t.Fatalf("materializeAttempt: %v", err)
	}
	if int(stats.zeroSkip) != chunkCount {
		t.Errorf("zeroSkip=%d, want %d (every chunk is zero)", stats.zeroSkip, chunkCount)
	}

	wantSHA256 := sha256.Sum256(make([]byte, totalSize))
	wantSHA := hex.EncodeToString(wantSHA256[:])
	gotSHA, err := SHA256File(rootfsPath)
	if err != nil {
		t.Fatalf("SHA256File: %v", err)
	}
	if gotSHA != wantSHA {
		t.Fatalf("all-zero materialized content mismatch:\n  got =%s\n  want=%s", gotSHA, wantSHA)
	}

	assertSparseOrSkip(t, rootfsPath, totalSize, 0)
}

// assertSparseOrSkip checks physical allocation via st_blocks (portable
// across the Linux hosts this ships to and the Darwin dev machines it's
// authored on, unlike SEEK_HOLE/SEEK_DATA which the standard `syscall`
// package doesn't expose on Darwin at all). It skips rather than fails
// when the platform can't answer the question (no Stat_t.Blocks, or the
// filesystem reports full physical allocation regardless of the holes we
// left) — the unconditional check callers must always run is the content
// hash, done separately by the caller.
func assertSparseOrSkip(t *testing.T, path string, logicalSize int64, wantAtLeastPhysical int64) {
	t.Helper()
	fi, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat %s: %v", path, err)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		t.Skip("platform doesn't expose syscall.Stat_t — can't probe physical allocation here")
	}
	physical := int64(st.Blocks) * 512
	if physical >= logicalSize {
		t.Skipf("filesystem reports full physical allocation (physical=%d logical=%d) — sparse files unsupported on this FS (or fully-allocated), skipping sparseness assertion",
			physical, logicalSize)
	}
	if physical < wantAtLeastPhysical {
		t.Errorf("physical allocation %d is smaller than the %d bytes of real (non-skipped) content — looks like data is missing, not just extra-sparse", physical, wantAtLeastPhysical)
	}
	t.Logf("sparse OK: logical=%d physical=%d (saved %d bytes)", logicalSize, physical, logicalSize-physical)
}

// --- PT_CAS_VERIFY_FULL mismatch → retry ---------------------------------

func TestMaterializeVerifyFullMismatchRetrySucceeds(t *testing.T) {
	t.Setenv("PT_CAS_VERIFY_FULL", "1")

	m := newTestMaterializer(t)
	manifest, expectedSHA, _, _ := buildMixedManifest(t, m)

	// Force a mismatch only on the zero-skip-enabled attempt, simulating a
	// bug that would make the zero-skip bookkeeping disagree with what's
	// actually on disk. The retry (zero-skip disabled) never fetches a
	// "skip" decision at all, so it isn't affected and should succeed
	// normally — proving the retry is what self-heals a skip-logic bug.
	var calls int32
	m.testForceVerifyMismatch = func(allowZeroSkip bool) bool {
		atomic.AddInt32(&calls, 1)
		return allowZeroSkip
	}

	dir := t.TempDir()
	rootfsPath := filepath.Join(dir, "rootfs.ext4")
	sidecar := rootfsPath + ".manifest-etag"
	if err := os.WriteFile(sidecar, []byte("stale-etag"), 0o644); err != nil {
		t.Fatalf("seed sidecar: %v", err)
	}

	stats, err := m.materializeWithRetry(context.Background(), "tpl-mismatch-recovers", rootfsPath, manifest, "")
	if err != nil {
		t.Fatalf("materializeWithRetry: unexpected error after self-healing retry: %v", err)
	}
	if stats.zeroSkip != 0 {
		t.Errorf("retry attempt (zero-skip disabled) reported zeroSkip=%d, want 0", stats.zeroSkip)
	}
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Errorf("testForceVerifyMismatch called %d times, want exactly 2 (one per attempt — no more than one retry)", got)
	}

	gotSHA, err := SHA256File(rootfsPath)
	if err != nil {
		t.Fatalf("SHA256File: %v", err)
	}
	if gotSHA != expectedSHA {
		t.Fatalf("content mismatch after recovering retry:\n  got =%s\n  want=%s", gotSHA, expectedSHA)
	}

	// The stale sidecar must have been purged by the mismatch cleanup and
	// never recreated (materializeAttempt/materializeWithRetry don't
	// write it — that's doMaterialize's job, which this test bypasses).
	if _, err := os.Stat(sidecar); !os.IsNotExist(err) {
		t.Errorf("stale .manifest-etag sidecar still present after mismatch cleanup (err=%v)", err)
	}

	// The tmp file must not linger.
	if _, err := os.Stat(rootfsPath + ".tmp"); !os.IsNotExist(err) {
		t.Errorf(".tmp file still present after a successful retry (err=%v)", err)
	}
}

func TestMaterializeVerifyFullMismatchRetryAlsoFails(t *testing.T) {
	t.Setenv("PT_CAS_VERIFY_FULL", "1")

	m := newTestMaterializer(t)
	manifest, _, _, _ := buildMixedManifest(t, m)

	// Force a mismatch on BOTH attempts — simulating genuine corruption
	// independent of zero-skip. The retry must not recover, and the
	// caller must see a real, structured error rather than silently
	// accepting a bad rootfs.
	var calls int32
	m.testForceVerifyMismatch = func(allowZeroSkip bool) bool {
		atomic.AddInt32(&calls, 1)
		return true
	}

	dir := t.TempDir()
	rootfsPath := filepath.Join(dir, "rootfs.ext4")

	_, err := m.materializeWithRetry(context.Background(), "tpl-mismatch-persists", rootfsPath, manifest, "")
	if err == nil {
		t.Fatal("materializeWithRetry: expected an error when both attempts mismatch, got nil")
	}
	var mismatch *verifyMismatchError
	if !errors.As(err, &mismatch) {
		t.Fatalf("expected the wrapped error to contain a *verifyMismatchError, got: %v", err)
	}
	if mismatch.TemplateID != "tpl-mismatch-persists" {
		t.Errorf("verifyMismatchError.TemplateID = %q, want %q", mismatch.TemplateID, "tpl-mismatch-persists")
	}
	if got := atomic.LoadInt32(&calls); got != 2 {
		t.Errorf("testForceVerifyMismatch called %d times, want exactly 2 (exactly one retry, not a retry loop)", got)
	}

	// No rootfs should have been left behind — both attempts must have
	// cleaned up their own tmp files.
	if _, statErr := os.Stat(rootfsPath); !os.IsNotExist(statErr) {
		t.Errorf("rootfs present after both attempts failed full-verify (statErr=%v)", statErr)
	}
	if _, statErr := os.Stat(rootfsPath + ".tmp"); !os.IsNotExist(statErr) {
		t.Errorf(".tmp file left behind after both attempts failed (statErr=%v)", statErr)
	}
}

func TestMaterializeDefaultModeIgnoresForcedMismatchHook(t *testing.T) {
	// PT_CAS_VERIFY_FULL intentionally left unset: the default path must
	// never even consult the full-verify machinery, so a hook that would
	// force a mismatch must have zero effect.
	m := newTestMaterializer(t)
	manifest, expectedSHA, _, _ := buildMixedManifest(t, m)
	m.testForceVerifyMismatch = func(allowZeroSkip bool) bool { return true }

	dir := t.TempDir()
	rootfsPath := filepath.Join(dir, "rootfs.ext4")

	stats, err := m.materializeAttempt(context.Background(), "tpl-default-mode", rootfsPath, manifest, "", true)
	if err != nil {
		t.Fatalf("materializeAttempt: unexpected error in default (no full-verify) mode: %v", err)
	}
	if stats.zeroSkip == 0 {
		t.Error("expected some zero-skip chunks in the mixed manifest")
	}
	gotSHA, err := SHA256File(rootfsPath)
	if err != nil {
		t.Fatalf("SHA256File: %v", err)
	}
	if gotSHA != expectedSHA {
		t.Fatalf("content mismatch in default mode:\n  got =%s\n  want=%s", gotSHA, expectedSHA)
	}
}
