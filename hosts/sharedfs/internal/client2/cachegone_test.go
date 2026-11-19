package client2

import (
	"bytes"
	"os"
	"testing"
)

// The cache file of an idle inode disappears from the local disk (an
// operator clearing a full disk, a cleanup of the cache directory). The next
// read must fetch the bytes again, not serve the empty file that reopening
// the path creates.
func TestCacheFileRemovedWhileIdleIsFetchedAgain(t *testing.T) {
	for _, size := range []int{7257, 3*int(cs) + 100} {
		a, b, _ := realPair(t, nil)
		want := rnd(size)
		ino := create(t, a, "f")
		writeAll(t, a, ino, 0, want)
		if got := readAll(t, b, "f"); !bytes.Equal(got, want) {
			t.Fatal("b: first read")
		}
		fd, _ := b.file(ino)
		fd.closeIdle()
		fd.mu.Lock()
		p, onDisk := fd.path, fd.onDisk
		fd.mu.Unlock()
		if !onDisk {
			t.Fatalf("size %d: cache file not on disk", size)
		}
		if err := os.Remove(p); err != nil {
			t.Fatal(err)
		}
		if got := readAll(t, b, "f"); !bytes.Equal(got, want) {
			t.Fatalf("size %d: read after the cache file was removed: %d bytes, %d NULs-only=%v", size, len(got), len(want), len(bytes.Trim(got, "\x00")) == 0)
		}
	}
}
