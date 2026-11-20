package client2

import (
	"bytes"
	"os"
	"testing"

	"github.com/kortix-ai/platinum/hosts/sharedfs/internal/wire2"
)

// A small file read from metad is cached in memory, never on the local
// disk; once the memory budget is half used its copy goes at the close, and
// the next open reads the file (and a newer version of it) whole again.
func TestSmallReadStaysInMemory(t *testing.T) {
	a, b, _ := realPair(t, nil)
	want := rnd(4000)
	ino := create(t, a, "f")
	writeAll(t, a, ino, 0, want)
	if got := readAll(t, b, "f"); !bytes.Equal(got, want) {
		t.Fatal("b: first read")
	}
	fd, _ := b.file(ino)
	fd.closeIdle()
	fd.mu.Lock()
	_, inMem := fd.f.(*memFile)
	onDisk := fd.onDisk
	fd.mu.Unlock()
	if onDisk || !inMem {
		t.Fatalf("small read cached on disk=%v in memory=%v", onDisk, inMem)
	}
	memFileBytes.Add(memFileBudget / 2) // the budget is half used
	defer memFileBytes.Add(-memFileBudget / 2)
	fd.closeIdle()
	fd.mu.Lock()
	gone := fd.f == nil && !fd.have
	fd.mu.Unlock()
	if !gone {
		t.Fatal("the idle small read kept its memory under budget pressure")
	}
	if got := readAll(t, b, "f"); !bytes.Equal(got, want) {
		t.Fatalf("read after the copy went: %d bytes", len(got))
	}
	want2 := rnd(5000)
	writeAll(t, a, ino, 0, want2)
	if got := readAll(t, b, "f"); !bytes.Equal(got, want2) {
		t.Fatalf("read of the new version: %d bytes, want %d", len(got), len(want2))
	}
}

// The cache file of an idle inode disappears from the local disk (an
// operator clearing a full disk, a cleanup of the cache directory). The next
// read must fetch the bytes again, not serve the empty file that reopening
// the path creates.
func TestCacheFileRemovedWhileIdleIsFetchedAgain(t *testing.T) {
	// (a version of at most InlineMax bytes read from metad is cached in
	// memory, never on disk: the smallest size here is just past it)
	for _, size := range []int{wire2.InlineMax + 1065, 3*int(cs) + 100} {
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
