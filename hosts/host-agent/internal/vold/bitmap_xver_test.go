//go:build linux

package vold

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// TestBitmapCrossVersion checks an epoch bitmap across vold versions, run by
// hand with one binary per version: VOLD_BM_XVER=create:<path> writes a
// known set of units with this build's layout, open:<path> checks them (and
// adds one) in a file another build wrote. It uses only what every version
// of the bitmap has.
func TestBitmapCrossVersion(t *testing.T) {
	op, path, ok := strings.Cut(os.Getenv("VOLD_BM_XVER"), ":")
	if !ok {
		t.Skip("set VOLD_BM_XVER=create:<path> or open:<path>")
	}
	const nBlocks = int64(1<<40) / BlockSize
	written := []int64{0, 7, 300 * unitsPerBlock, nBlocks*unitsPerBlock - 1}
	zeros := []int64{5000 * unitsPerBlock}
	b, err := openBitmap(path, nBlocks)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer b.close()
	switch op {
	case "create":
		for _, u := range written {
			b.setWritten(u, u+1)
		}
		for _, u := range zeros {
			b.setZero(u, u+1)
		}
	case "open":
		for _, u := range written {
			if b.state(u) != unitWritten {
				t.Fatalf("unit %d not written", u)
			}
		}
		for _, u := range zeros {
			if b.state(u) != unitZero {
				t.Fatalf("unit %d not zero", u)
			}
		}
		if b.state(8) != unitNone {
			t.Fatal("unit 8 set")
		}
		if got := fmt.Sprint(b.dirtyBlocks()); got != fmt.Sprint([]int64{0, 300, 5000, nBlocks - 1}) {
			t.Fatalf("dirty blocks %s", got)
		}
		b.setWritten(9, 10)
		if b.state(9) != unitWritten {
			t.Fatal("a write to the reopened bitmap did not stick")
		}
	}
	hdr, _ := os.ReadFile(path)
	fmt.Printf("XVER %s ok layout=%s\n", op, hdr[:4])
}
