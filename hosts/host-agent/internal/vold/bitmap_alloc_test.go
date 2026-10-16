//go:build linux

package vold

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/unix"
)

// A hole in the mapped bitmap is a SIGBUS waiting for a full disk: the page
// fault that fills it has to allocate, and vold died that way (losing the
// written bits of fsynced data). The file must have no holes once it is open.
func TestOpenBitmapLeavesNoHoles(t *testing.T) {
	for _, fresh := range []bool{true, false} {
		path := filepath.Join(t.TempDir(), "epoch.bm")
		const nBlocks = 2048
		_, _, _, total := bitmapLayout(nBlocks)
		if !fresh { // a sparse file from a vold that predates the preallocation
			f, err := os.Create(path)
			if err != nil {
				t.Fatal(err)
			}
			f.Write(append(bitmapMagic[:], make([]byte, 4)...))
			var n [8]byte
			n[0], n[1] = nBlocks&0xff, nBlocks>>8
			f.WriteAt(n[:], 8)
			f.Truncate(total)
			f.Close()
		}
		b, err := openBitmap(path, nBlocks)
		if err != nil {
			t.Fatalf("fresh=%v: open: %v", fresh, err)
		}
		// st_blocks, not SEEK_HOLE: preallocated (unwritten) extents read as
		// zeros and SEEK_HOLE reports them as holes, but they are allocated.
		var st unix.Stat_t
		if err := unix.Stat(path, &st); err != nil {
			t.Fatal(err)
		}
		if st.Blocks*512 < total {
			t.Fatalf("fresh=%v: %d of %d bytes allocated: the mapping can still fault on allocation", fresh, st.Blocks*512, total)
		}
		b.close()
	}
}
