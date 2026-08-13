//go:build linux

package cas

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

// holesSupported probes the filesystem under test rather than guessing from
// the fstype: a fully sparse file must report "no data anywhere" (ENXIO). A
// filesystem that answers 0 has no notion of a hole and the assertion below
// would be measuring the filesystem, not us.
func holesSupported(t *testing.T, dir string) bool {
	t.Helper()
	f, err := os.Create(filepath.Join(dir, ".hole-probe"))
	if err != nil {
		t.Fatalf("hole probe: %v", err)
	}
	defer f.Close()
	if err := f.Truncate(int64(ChunkSize)); err != nil {
		t.Fatalf("hole probe truncate: %v", err)
	}
	_, err = unix.Seek(int(f.Fd()), 0, unix.SEEK_DATA)
	return err == unix.ENXIO
}

func TestZeroSkipLeavesTheRegionSparse(t *testing.T) {
	// The mechanism, not the side effect. Skipping is only worth anything
	// because the skipped region stays a HOLE — a hole is what costs no extent,
	// and no extent is what makes the hourly whole-file reflink cheap. A future
	// change that "helpfully" pre-allocated or zero-filled the target would keep
	// every other test in this file green while restoring the whole regression.
	if !holesSupported(t, t.TempDir()) {
		t.Skip("filesystem under test does not report holes (SEEK_DATA) — nothing to assert")
	}
	r := newRig(t, "tpl_zero_sparse")
	blob, _ := zeroChunkContent()
	r.publish(blob)
	if err := r.materialize(int64(len(blob))); err != nil {
		t.Fatalf("materialize: %v", err)
	}

	f, err := os.Open(r.rootfs)
	if err != nil {
		t.Fatalf("open rootfs: %v", err)
	}
	defer f.Close()
	// Chunks 1 and 2 are zeros. Seeking for data from the start of chunk 1 must
	// land at or after chunk 3, the next chunk that carries any.
	off, err := unix.Seek(int(f.Fd()), int64(ChunkSize), unix.SEEK_DATA)
	if err != nil {
		t.Fatalf("SEEK_DATA: %v", err)
	}
	if off < int64(ChunkSize)*3 {
		t.Fatalf("first data after offset %d is at %d, want >= %d — the zero chunks were allocated anyway, "+
			"so they still cost an extent each every time this file is reflinked",
			ChunkSize, off, ChunkSize*3)
	}
}
