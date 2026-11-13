package vold

import (
	"context"
	"encoding/binary"
	"errors"
	"sync/atomic"
	"testing"
	"time"
)

// craftedSB is a reader over a zero image whose superblock is sb.
func craftedSB(edit func(sb []byte)) func(off int64, p []byte) error {
	sb := make([]byte, 1024)
	binary.LittleEndian.PutUint32(sb[0x00:], 8192*32) // inodes: 32 groups of 8192
	binary.LittleEndian.PutUint32(sb[0x04:], 1<<20)   // 4 GiB of 4 KiB blocks
	binary.LittleEndian.PutUint32(sb[0x18:], 2)
	binary.LittleEndian.PutUint32(sb[0x20:], 32768)
	binary.LittleEndian.PutUint32(sb[0x28:], 8192)
	binary.LittleEndian.PutUint16(sb[0x38:], ext4Magic)
	binary.LittleEndian.PutUint16(sb[0x58:], 256)
	binary.LittleEndian.PutUint32(sb[0x60:], ext4Incompat64Bit)
	binary.LittleEndian.PutUint16(sb[0xFE:], 64)
	edit(sb)
	return func(off int64, p []byte) error {
		clear(p)
		if off == 1024 {
			copy(p, sb)
		}
		return nil
	}
}

// The geometry comes from the guest: one that would size a buffer by the
// image instead of by the filesystem is refused before anything is
// allocated.
func TestExt4GeomRefusesCraftedSuperblocks(t *testing.T) {
	const size = 4 << 30
	le16 := func(o int, v uint16) func([]byte) {
		return func(sb []byte) { binary.LittleEndian.PutUint16(sb[o:], v) }
	}
	le32 := func(o int, v uint32) func([]byte) {
		return func(sb []byte) { binary.LittleEndian.PutUint32(sb[o:], v) }
	}
	if _, err := readExt4Geom(craftedSB(func([]byte) {}), size); err != nil {
		t.Fatalf("the sane superblock: %v", err)
	}
	for name, edit := range map[string]func([]byte){
		"one block per group":      le32(0x20, 1),
		"huge descriptors":         le16(0xFE, 4096),
		"odd descriptor size":      le16(0xFE, 96),
		"huge inodes per group":    le32(0x28, 1<<30),
		"inode count off":          le32(0x00, 12345),
		"inode size past a block":  le16(0x58, 8192),
		"inode size not a power":   le16(0x58, 300),
		"more blocks than the img": le32(0x04, 1<<30),
		"fast_commit":              le32(0x5C, 0x400),
	} {
		if g, err := readExt4Geom(craftedSB(edit), size); err == nil {
			t.Errorf("%s: accepted (%d groups, %d bytes of descriptors)", name, len(g.groups), g.gdtLen)
		}
	}
}

// crafted extent trees: a directory whose index nodes all point at the same
// next-level node (exponential), and one whose node points at itself.
func TestExt4DirScanBoundsCraftedExtentTrees(t *testing.T) {
	const bs = 4096
	img := make([]byte, 64<<20)
	le16 := func(b []byte, o int, v uint16) { binary.LittleEndian.PutUint16(b[o:], v) }
	le32 := func(b []byte, o int, v uint32) { binary.LittleEndian.PutUint32(b[o:], v) }
	node := func(b []byte, depth uint16, entries int, child uint32) {
		le16(b, 0, ext4ExtentMagic)
		le16(b, 2, uint16(entries))
		le16(b, 4, uint16(entries))
		le16(b, 6, depth)
		for k := 0; k < entries; k++ {
			e := b[12+12*k:]
			if depth == 0 {
				le16(e, 4, 1)
				le32(e, 8, child)
			} else {
				le32(e, 4, child)
			}
		}
	}
	// Levels at fs blocks 1000 (depth 3) .. 1003 (depth 0), each full.
	per := (bs - 12) / 12
	for lv := 0; lv < 4; lv++ {
		node(img[(1000+lv)*bs:], uint16(3-lv), per, uint32(1001+lv))
	}
	node(img[2000*bs:], 1, 4, 2000) // depth 1 pointing at itself
	const table, dirs = 256, 200
	for i := 0; i < dirs; i++ {
		ino := img[table*bs+256*i:]
		le16(ino, 0x0, 0x41ED)
		le16(ino, 0x1A, 2)
		le32(ino, 0x20, ext4InodeExtents)
		if i == 0 {
			node(ino[0x28:0x28+60], 2, 4, 2000)
		} else {
			node(ino[0x28:0x28+60], 4, 4, 1000)
		}
	}
	g := &ext4Geom{size: int64(len(img)), bs: bs, inodeSize: 256,
		groups: []ext4Group{{inodeTable: table, usedInodes: dirs}}}
	var reads atomic.Int64
	read := func(off int64, p []byte) error {
		reads.Add(1)
		copy(p, img[off:])
		return nil
	}
	start := time.Now()
	_, err := g.dirBlocks(context.Background(), read, 4)
	if err == nil {
		t.Fatal("the crafted trees scanned without an error")
	}
	if n := reads.Load(); n > ext4MaxNodesPerScan+16 {
		t.Fatalf("%d reads, past the scan's budget of %d", n, ext4MaxNodesPerScan)
	}
	// The read count above is the bound; this only catches a scan that never
	// ends. It is 0.3 s plain and 6-11 s under -race on a shared runner.
	if el := time.Since(start); el > 60*time.Second {
		t.Fatalf("scan took %v", el)
	}

	// A canceled scan stops inside a tree, not after it.
	ctx, cancel := context.WithCancel(context.Background())
	reads.Store(0)
	slow := func(off int64, p []byte) error {
		if reads.Add(1) == 10 {
			cancel()
		}
		copy(p, img[off:])
		return nil
	}
	if _, err := g.dirBlocks(ctx, slow, 1); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled scan: %v", err)
	}
	if n := reads.Load(); n > 20 {
		t.Fatalf("canceled scan read %d nodes", n)
	}
}
