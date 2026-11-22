//go:build linux

package vold

import (
	"bytes"
	"context"
	"io/fs"
	"path/filepath"
	"syscall"
	"testing"
)

// A mount of the 1024 GiB size class, the largest: the overlay is a sparse
// file sized to the image, so a write at either end costs what it wrote, and
// both ends commit and read back. The epoch bitmap allocates its header and
// directory, then one 4 KiB leaf per 64 MiB the writes touched (openBitmap:
// never a hole under a store), not the 65 MiB its whole image would take.
func TestMountOfTheLargestSizeClass(t *testing.T) {
	const size = int64(1024) << 30
	m := newTestMount(t, size)
	ctx := context.Background()
	if n := m.ls.Load().base.NBlocks(); n != size/BlockSize {
		t.Fatalf("base has %d blocks, want %d", n, size/BlockSize)
	}
	head := bytes.Repeat([]byte("head"), UnitSize/4)
	tail := bytes.Repeat([]byte("tail"), UnitSize/4)
	if err := m.writeAt(ctx, head, 4096); err != nil {
		t.Fatal(err)
	}
	if err := m.writeAt(ctx, tail, size-int64(len(tail))); err != nil {
		t.Fatal(err)
	}
	_, leafOff, bitmapBytes := leafLayout(size / BlockSize)
	var bitmaps, other int64
	if err := filepath.WalkDir(m.dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		var st syscall.Stat_t
		if err := syscall.Stat(p, &st); err != nil {
			return err
		}
		if filepath.Ext(p) != ".bitmap" {
			other += st.Blocks * 512
			return nil
		}
		// The header and directory, plus at most the two leaves written.
		if a := st.Blocks * 512; st.Size != bitmapBytes || a < leafOff || a > leafOff+2*leafBytes+64<<10 {
			t.Errorf("%s: size %d, allocated %d, want about %d", filepath.Base(p), st.Size, a, leafOff+2*leafBytes)
		}
		bitmaps++
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if bitmaps == 0 {
		t.Fatal("no epoch bitmap in the mount's directory")
	}
	if other > 1<<20 {
		t.Fatalf("two unit writes allocated %d bytes on the host besides the bitmaps", other)
	}
	if _, err := m.switchEpoch(false); err != nil {
		t.Fatal(err)
	}
	commitOldest(t, m)
	base := m.ls.Load().base
	if base.At(0).IsZero() || base.At(size/BlockSize-1).IsZero() {
		t.Fatal("the commit lost a block at an end of the image")
	}
	for _, c := range []struct {
		off  int64
		want []byte
	}{{4096, head}, {size - int64(len(tail)), tail}} {
		got := make([]byte, len(c.want))
		if err := m.readAt(ctx, got, c.off); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, c.want) {
			t.Fatalf("read at %d differs after the commit", c.off)
		}
	}
}
