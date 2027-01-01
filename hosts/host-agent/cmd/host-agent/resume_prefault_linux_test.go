//go:build linux

package main

import (
	"os"
	"path/filepath"
	"testing"
)

// TestDataExtentsSkipsHoles builds a sparse file — one data block, a 1 MiB
// hole, then another data block — and asserts dataExtents reports only the two
// backed ranges and sums their bytes, never the hole. On a filesystem without
// SEEK_HOLE support the file comes back as a single extent (or none); the test
// skips rather than fail, since the production filesystem (XFS) supports it and
// the fallback (decline to warm) is covered by readaheadBudget.
func TestDataExtentsSkipsHoles(t *testing.T) {
	const (
		blk  = int64(4096)
		hole = int64(1) << 20
	)
	path := filepath.Join(t.TempDir(), "memory-ranges")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	buf := make([]byte, blk)
	for i := range buf {
		buf[i] = 0xAB
	}
	// Data at offset 0.
	if _, err := f.WriteAt(buf, 0); err != nil {
		t.Fatal(err)
	}
	// Data again after a hole, leaving [blk, blk+hole) unwritten.
	secondOff := blk + hole
	if _, err := f.WriteAt(buf, secondOff); err != nil {
		t.Fatal(err)
	}
	if err := f.Sync(); err != nil {
		t.Fatal(err)
	}
	fi, err := f.Stat()
	if err != nil {
		t.Fatal(err)
	}

	exts, dataBytes := dataExtents(int(f.Fd()), fi.Size())
	if len(exts) < 2 {
		t.Skipf("filesystem reported %d extent(s) — no SEEK_HOLE sparseness here; nothing to assert", len(exts))
	}
	if len(exts) != 2 {
		t.Fatalf("expected 2 data extents, got %d: %+v", len(exts), exts)
	}
	// The hole must not be counted: total data is the two blocks, far under the
	// logical file size (which includes the 1 MiB hole).
	if dataBytes != 2*blk {
		t.Fatalf("dataBytes = %d, want %d (two %d-byte blocks, hole excluded)", dataBytes, 2*blk, 2*blk)
	}
	if dataBytes >= fi.Size() {
		t.Fatalf("dataBytes %d should be well under logical size %d (hole skipped)", dataBytes, fi.Size())
	}
	if exts[0].off != 0 {
		t.Fatalf("first extent off = %d, want 0", exts[0].off)
	}
	if exts[1].off != secondOff {
		t.Fatalf("second extent off = %d, want %d", exts[1].off, secondOff)
	}
}
