//go:build linux

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

// Holes only where the bytes were zero: the file must read back identically,
// and a block with anything in it (the journal superblock) keeps its data.
func TestPunchZeroBlocksKeepsEveryNonZeroBlock(t *testing.T) {
	const bs = 4096
	p := filepath.Join(t.TempDir(), "img")
	want := make([]byte, 6*bs)
	copy(want[bs:], []byte("journal superblock"))
	want[5*bs-1] = 0xff // the last byte of block 4
	if err := os.WriteFile(p, want, 0o644); err != nil {
		t.Fatal(err)
	}
	before := allocatedOnDisk(t, p)
	punched, err := punchZeroBlocks(p, 0, int64(len(want)), bs)
	if err != nil {
		t.Fatal(err)
	}
	if punched != 4*bs { // blocks 0, 2, 3, 5
		t.Fatalf("punched %d bytes, want %d", punched, 4*bs)
	}
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatal("the file reads back differently after punching")
	}
	if after := allocatedOnDisk(t, p); after >= before {
		t.Fatalf("nothing was freed: %d -> %d bytes allocated", before, after)
	}
}
