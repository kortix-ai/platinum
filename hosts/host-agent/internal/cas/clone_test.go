package cas

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// The materializer's contract is that cloning is an optimization and the pwrite
// is the guarantee. These tests pin that: whatever cloneChunkInto does on the
// filesystem under test — succeed on XFS/btrfs with reflink, fail on ext4,
// tmpfs, macOS — the assembled bytes must be identical either way, and a clone
// failure must never surface as an error.
//
// They go through placeChunk, the SAME function doMaterialize's assembly loop
// calls. A test that re-implements the clone-then-fallback sequence proves
// nothing about production, because the two copies drift.
//
// Which branch actually ran is asserted, not merely logged. On a filesystem
// without reflink every chunk MUST report copied (that is the fallback working);
// on one with reflink every full-size chunk MUST report cloned (otherwise the
// feature has silently stopped engaging and the only symptom in prod is the
// spawn latency it was built to remove coming back). CI runs the package twice:
// once on the runner's ext4 root, once on a loop-backed XFS with reflink=1.

// withChunkCache points LocalChunkPath at a scratch dir on the filesystem under
// test, so the chunk cache and the assembled file share a device — the
// precondition for any clone to be possible at all.
func withChunkCache(t *testing.T, dir string) {
	t.Helper()
	prev := LocalChunkDir
	LocalChunkDir = dir
	t.Cleanup(func() { LocalChunkDir = prev })
}

// writeCachedChunk writes size random bytes into the chunk cache under their
// real sha256, exactly as fetchChunk's cache write does, and returns the sha
// plus the bytes.
func writeCachedChunk(t *testing.T, size int) (string, []byte) {
	t.Helper()
	buf := make([]byte, size)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand: %v", err)
	}
	sum := sha256.Sum256(buf)
	sha := hex.EncodeToString(sum[:])
	p := LocalChunkPath(sha)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatalf("mkdir chunk shard: %v", err)
	}
	if err := os.WriteFile(p, buf, 0o644); err != nil {
		t.Fatalf("write chunk: %v", err)
	}
	return sha, buf
}

// reflinkSupported probes the filesystem under test with a real clone, issued
// through x/sys/unix rather than through cloneChunkInto (see reflinkProbe).
// This is the only honest way to know: there is no portable "does this mount
// support reflink" query, and guessing from the fstype is how a broken clone
// path gets excused as "must be ext4".
func reflinkSupported(t *testing.T, dir string) bool {
	t.Helper()
	src := filepath.Join(dir, ".reflink-probe-src")
	if err := os.WriteFile(src, bytes.Repeat([]byte{0x5a}, 64<<10), 0o644); err != nil {
		t.Fatalf("probe src: %v", err)
	}
	dst, err := os.Create(filepath.Join(dir, ".reflink-probe-dst"))
	if err != nil {
		t.Fatalf("probe dst: %v", err)
	}
	defer dst.Close()
	if err := dst.Truncate(64 << 10); err != nil {
		t.Fatalf("probe truncate: %v", err)
	}
	return reflinkProbe(dst, src, 64<<10, 0) == nil
}

// assemble places every chunk through the production placeChunk and reports,
// per chunk, whether the clone took. Sequential; the concurrent production
// shape is TestConcurrentAssemblyIntoOneFile below.
func assemble(t *testing.T, out *os.File, shas []string, datas [][]byte, chunkSize int) []bool {
	t.Helper()
	took := make([]bool, len(shas))
	for i, sha := range shas {
		cloned, err := placeChunk(out, sha, datas[i], int64(i)*int64(chunkSize))
		if err != nil {
			t.Fatalf("chunk %d: %v", i, err)
		}
		took[i] = cloned
	}
	return took
}

func countTrue(b []bool) (n int) {
	for _, v := range b {
		if v {
			n++
		}
	}
	return n
}

// Whichever path each chunk takes, the assembled file must be byte-identical to
// the concatenation of its chunks — and the path taken must be the one this
// filesystem can actually do, not a silent fallback.
func TestAssemblyIsIdenticalCloneOrCopy(t *testing.T) {
	const chunkSize = 64 << 10
	const n = 8
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "cache"))
	reflink := reflinkSupported(t, dir)

	var shas []string
	var datas [][]byte
	var want bytes.Buffer
	for i := 0; i < n; i++ {
		sha, d := writeCachedChunk(t, chunkSize)
		shas = append(shas, sha)
		datas = append(datas, d)
		want.Write(d)
	}

	outPath := filepath.Join(dir, "assembled.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := out.Truncate(int64(n * chunkSize)); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	took := assemble(t, out, shas, datas, chunkSize)
	if err := out.Sync(); err != nil {
		t.Fatalf("sync: %v", err)
	}
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if !bytes.Equal(got, want.Bytes()) {
		t.Fatalf("assembled bytes differ (cloned=%d of %d)", countTrue(took), n)
	}

	cloned := countTrue(took)
	if reflink && cloned != n {
		t.Fatalf("reflink filesystem cloned only %d of %d block-aligned chunks; "+
			"the fast path has stopped engaging and assembly is silently back to copying", cloned, n)
	}
	if !reflink && cloned != 0 {
		t.Fatalf("filesystem refused the probe clone but %d chunks reported cloned", cloned)
	}
	t.Logf("cloned=%d copied=%d reflink=%v on %s", cloned, n-cloned, reflink, dir)
}

// A missing chunk file is a normal, expected condition: primeLocalCache and
// fetchChunk's cache write are both best-effort. It must report an error (so
// the caller falls back) and must never panic or partially write.
func TestCloneMissingChunkFallsBack(t *testing.T) {
	dir := t.TempDir()
	out, err := os.Create(filepath.Join(dir, "out.img"))
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	defer out.Close()

	if err := cloneChunkInto(out, filepath.Join(dir, "does-not-exist"), 4096, 0); err == nil {
		t.Fatal("cloning a nonexistent chunk must return an error so the caller pwrites instead")
	}

	// The failed clone must not have left anything behind.
	fi, err := out.Stat()
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if fi.Size() != 0 {
		t.Fatalf("failed clone wrote %d bytes; it must be a no-op", fi.Size())
	}
}

// The fallback ORDER is the contract: when the cached chunk is gone, placeChunk
// must still land the bytes it was handed. This is the assertion that catches a
// refactor which returns early on clone failure.
func TestPlaceChunkWritesWhenCacheMissing(t *testing.T) {
	const size = 8 << 10
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "cache"))

	sha, data := writeCachedChunk(t, size)
	if err := os.Remove(LocalChunkPath(sha)); err != nil {
		t.Fatalf("remove cached chunk: %v", err)
	}

	outPath := filepath.Join(dir, "out.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	cloned, err := placeChunk(out, sha, data, 0)
	if err != nil {
		t.Fatalf("placeChunk: %v", err)
	}
	if cloned {
		t.Fatal("clone reported success with no chunk file on disk")
	}
	out.Sync()
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if !bytes.Equal(got, data) {
		t.Fatal("cache miss did not fall back to writing the bytes")
	}
}

// A trailing partial chunk is the common non-block-aligned case. Whether the
// filesystem accepts the clone or refuses it, the bytes must land correctly —
// and the full chunk before it must still clone where reflink is available.
func TestPartialTrailingChunk(t *testing.T) {
	const chunkSize = 64 << 10
	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "cache"))
	reflink := reflinkSupported(t, dir)

	fullSha, fullData := writeCachedChunk(t, chunkSize)
	tailSha, tailData := writeCachedChunk(t, 1234) // deliberately unaligned

	outPath := filepath.Join(dir, "out.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := out.Truncate(int64(chunkSize + len(tailData))); err != nil {
		t.Fatalf("truncate: %v", err)
	}
	took := assemble(t, out, []string{fullSha, tailSha}, [][]byte{fullData, tailData}, chunkSize)
	out.Sync()
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	want := append(append([]byte{}, fullData...), tailData...)
	if !bytes.Equal(got, want) {
		t.Fatal("partial trailing chunk did not land correctly")
	}
	if reflink && !took[0] {
		t.Fatal("block-aligned chunk did not clone on a reflink filesystem")
	}
	// The tail may clone (source ends at EOF) or be refused for alignment —
	// both are correct, which is exactly why the bytes are what we assert.
	t.Logf("full cloned=%v tail cloned=%v reflink=%v", took[0], took[1], reflink)
}

// The production shape: PT_CAS_PARALLELISM goroutines placing chunks into ONE
// shared *os.File, some issuing FICLONERANGE and some pwriting into disjoint
// ranges of the same fd at the same time. Nothing else in this package executes
// that, and it is where an fd-sharing or offset-arithmetic bug would show up as
// a wrong-bytes rootfs rather than a test failure. Run under -race in CI.
func TestConcurrentAssemblyIntoOneFile(t *testing.T) {
	const chunkSize = 64 << 10
	const n = 256
	const parallel = 64 // PT_CAS_PARALLELISM on the live hosts

	dir := t.TempDir()
	withChunkCache(t, filepath.Join(dir, "cache"))
	reflink := reflinkSupported(t, dir)

	shas := make([]string, n)
	datas := make([][]byte, n)
	var want bytes.Buffer
	evicted := 0
	for i := 0; i < n; i++ {
		sha, d := writeCachedChunk(t, chunkSize)
		shas[i] = sha
		datas[i] = d
		want.Write(d)
		// Every third chunk is missing from the cache, so clones and pwrites
		// are interleaved on the same fd instead of the run being all one path.
		if i%3 == 0 {
			if err := os.Remove(LocalChunkPath(sha)); err != nil {
				t.Fatalf("evict chunk %d: %v", i, err)
			}
			evicted++
		}
	}

	outPath := filepath.Join(dir, "assembled.img")
	out, err := os.Create(outPath)
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if err := out.Truncate(int64(n * chunkSize)); err != nil {
		t.Fatalf("truncate: %v", err)
	}

	took := make([]bool, n)
	errs := make([]error, n)
	sem := make(chan struct{}, parallel)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		sem <- struct{}{}
		go func(idx int) {
			defer wg.Done()
			defer func() { <-sem }()
			took[idx], errs[idx] = placeChunk(out, shas[idx], datas[idx], int64(idx)*int64(chunkSize))
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("chunk %d: %v", i, err)
		}
	}
	if err := out.Sync(); err != nil {
		t.Fatalf("sync: %v", err)
	}
	out.Close()

	got, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read back: %v", err)
	}
	if !bytes.Equal(got, want.Bytes()) {
		// Report the first divergence by chunk index — a concurrency bug here
		// typically lands one chunk at the wrong offset, and "bytes differ" on
		// a 16 MiB file is useless without it.
		for i := 0; i < n; i++ {
			off := i * chunkSize
			if !bytes.Equal(got[off:off+chunkSize], datas[i]) {
				t.Fatalf("chunk %d landed wrong (cloned=%v, %d-way concurrent, reflink=%v)",
					i, took[i], parallel, reflink)
			}
		}
		t.Fatal("assembled bytes differ but every chunk range matches")
	}

	cloned := countTrue(took)
	wantCloned := 0
	if reflink {
		wantCloned = n - evicted
	}
	if cloned != wantCloned {
		t.Fatalf("cloned=%d, want %d (n=%d evicted=%d reflink=%v) — a concurrent clone "+
			"is failing where the sequential one succeeds", cloned, wantCloned, n, evicted, reflink)
	}
	t.Logf("%d-way: cloned=%d copied=%d reflink=%v", parallel, cloned, n-cloned, reflink)
}
