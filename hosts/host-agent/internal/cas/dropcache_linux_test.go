//go:build linux

package cas

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"unsafe"

	"golang.org/x/sys/unix"
)

// residentPages counts p's pages in the page cache (mincore over a mapping).
func residentPages(t *testing.T, p string) int {
	t.Helper()
	f := mustOpen(t, p)
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}
	m, err := unix.Mmap(int(f.Fd()), 0, int(fi.Size()), unix.PROT_READ, unix.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Munmap(m)
	vec := make([]byte, (len(m)+os.Getpagesize()-1)/os.Getpagesize())
	if _, _, e := unix.Syscall(unix.SYS_MINCORE, uintptr(unsafe.Pointer(&m[0])), uintptr(len(m)), uintptr(unsafe.Pointer(&vec[0]))); e != 0 {
		t.Fatal(e)
	}
	n := 0
	for _, b := range vec {
		n += int(b & 1)
	}
	return n
}

// A stop snapshot's upload reads a clone that is deleted after it: with
// DropReadCache it leaves none of the file in the page cache, where a plain
// upload of the same file leaves every page it read.
func TestDropReadCacheLeavesTheUploadedFileUncached(t *testing.T) {
	withChunkCache(t, filepath.Join(t.TempDir(), "chunks"))
	_, uploader := newUploadTestStore(t)
	const size = 6 * ChunkSize
	content := make([]byte, size)
	for i := range content {
		content[i] = byte(i%251 + 1)
	}
	for _, c := range []struct {
		drop bool
		name string
	}{{false, "kept"}, {true, "dropped"}} {
		p := filepath.Join(t.TempDir(), c.name+".img")
		if err := os.WriteFile(p, content, 0o600); err != nil {
			t.Fatal(err)
		}
		// Start from an uncached file, so whatever is cached after is the upload's read.
		f := mustOpen(t, p)
		_ = f.Sync()
		_ = unix.Fadvise(int(f.Fd()), 0, 0, unix.FADV_DONTNEED)
		f.Close()
		if _, err := ChunkAndUpload(context.Background(), uploader, p, c.name, UploadOptions{DropReadCache: c.drop}); err != nil {
			t.Fatalf("%s upload: %v", c.name, err)
		}
		got, all := residentPages(t, p), size/os.Getpagesize()
		if c.drop && got != 0 {
			t.Fatalf("DropReadCache: %d of %d pages still cached", got, all)
		}
		if !c.drop && got < all/2 {
			t.Skipf("a plain upload left only %d of %d pages cached: this filesystem does not cache reads, the test proves nothing", got, all)
		}
	}
}
