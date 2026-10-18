//go:build linux

package cas

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// A sparse file uploads to exactly the manifest its dense twin does, while the
// producer reads only the chunks that hold data. Layout (1 MiB chunks): data in
// chunk 0, a hole for chunks 1-3, data in chunk 4 that is zeros on disk (written,
// so not a hole: it must be read and still hash as zeros), a hole for 5-8 and a
// short tail of hole. Every zero position must name the zero chunk, and the tail
// its own shorter one.
func TestSparseUploadMatchesDenseAndSkipsTheHoles(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	logs := captureLog(t)
	_, uploader := newUploadTestStore(t)

	const size = 9*ChunkSize + ChunkSize/3
	content := make([]byte, size)
	for i := 0; i < ChunkSize; i++ {
		content[i] = byte(i%253 + 1)
	}
	dir := t.TempDir()
	dense := filepath.Join(dir, "dense.ext4")
	if err := os.WriteFile(dense, content, 0o600); err != nil {
		t.Fatal(err)
	}
	sparse := filepath.Join(dir, "sparse.ext4")
	f, err := os.Create(sparse)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.Truncate(size); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(content[:ChunkSize], 0); err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteAt(make([]byte, ChunkSize), 4*ChunkSize); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	f.Close()
	// Skip on a filesystem that does not report holes (the test would prove nothing).
	if d, err := unix.Seek(int(mustOpen(t, sparse).Fd()), ChunkSize, unix.SEEK_DATA); err != nil || d != 4*ChunkSize {
		t.Skipf("this filesystem reports no hole at chunk 1 via SEEK_DATA (%d, %v)", d, err)
	}

	want, err := ChunkAndUpload(context.Background(), uploader, dense, "dense", UploadOptions{})
	if err != nil {
		t.Fatalf("dense upload: %v", err)
	}
	logs.Reset()
	got, err := ChunkAndUpload(context.Background(), uploader, sparse, "sparse", UploadOptions{})
	if err != nil {
		t.Fatalf("sparse upload: %v", err)
	}
	if len(got.Chunks) != len(want.Chunks) || got.TotalSize != want.TotalSize {
		t.Fatalf("sparse manifest has %d chunks / %d bytes, dense %d / %d", len(got.Chunks), got.TotalSize, len(want.Chunks), want.TotalSize)
	}
	for i := range want.Chunks {
		if got.Chunks[i] != want.Chunks[i] {
			t.Fatalf("chunk %d: sparse %s, dense %s", i, got.Chunks[i], want.Chunks[i])
		}
	}
	zero, tail := zeroChunkSHA(ChunkSize), zeroChunkSHA(ChunkSize/3)
	for _, i := range []int{1, 2, 3, 4, 5, 8} {
		if got.Chunks[i] != zero {
			t.Fatalf("chunk %d is %s, want the zero chunk", i, got.Chunks[i])
		}
	}
	if got.Chunks[9] != tail {
		t.Fatalf("tail chunk is %s, want the zero chunk of its own length", got.Chunks[9])
	}
	// Chunks 1-3, 5-8 and the tail are holes (8); 0 and 4 are read.
	if !strings.Contains(logs.String(), " holes=8 ") {
		t.Fatalf("summary line does not report 8 chunks named without a read:\n%s", logs.String())
	}
}

func mustOpen(t *testing.T, p string) *os.File {
	t.Helper()
	f, err := os.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { f.Close() })
	return f
}
