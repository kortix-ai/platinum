package vold

// ext4 geometry: where a volume's filesystem keeps its metadata, in 1 MiB
// image blocks. The prewarm pulls these first, and a mount's cold read that
// lands in one of them fetches its neighbours too (metaprefetch.go): a walk
// of the tree (dockerd and BuildKit setup, `find`, a package manager's scan)
// reads inode tables, bitmaps and directory blocks in an order no
// sequential-readahead heuristic sees.

import (
	"context"
	"encoding/binary"
	"fmt"
	"sort"
	"sync"
	"sync/atomic"
)

// ext4 on-disk constants (fs/ext4/ext4.h).
const (
	ext4Magic          = 0xEF53
	ext4Incompat64Bit  = 0x80
	ext4IncompatMetaBG = 0x10
	ext4BGInodeUninit  = 0x1
	ext4MaxMetaBlocks  = 1 << 16 // 64 GiB of metadata blocks: never in practice

	ext4InodeExtents    = 0x80000
	ext4InodeInlineData = 0x10000000
	ext4ExtentMagic     = 0xF30A
	ext4ExtentMaxDepth  = 5
	ext4ModeDir         = 0x4000
)

// ext4Group is one block group's metadata, in filesystem blocks.
type ext4Group struct {
	blockBitmap, inodeBitmap, inodeTable int64
	usedInodes                           int64 // 0 when the group's inodes are uninitialised
}

// ext4Geom is a filesystem's layout as its superblock and group descriptors
// give it.
type ext4Geom struct {
	size      int64 // image bytes
	bs        int64 // filesystem block size
	inodeSize int64
	gdtOff    int64
	gdtLen    int64
	groups    []ext4Group
}

// readExt4Geom parses the superblock and the descriptor table. read reads
// the image. An image that is not ext4, or uses meta_bg (descriptors spread
// over the disk), is an error.
func readExt4Geom(read func(off int64, p []byte) error, size int64) (*ext4Geom, error) {
	sb := make([]byte, 1024)
	if err := read(1024, sb); err != nil {
		return nil, err
	}
	le16 := func(b []byte, o int) uint64 { return uint64(binary.LittleEndian.Uint16(b[o:])) }
	le32 := func(b []byte, o int) uint64 { return uint64(binary.LittleEndian.Uint32(b[o:])) }
	if le16(sb, 0x38) != ext4Magic {
		return nil, fmt.Errorf("not ext4")
	}
	logBS := le32(sb, 0x18)
	if logBS > 6 {
		return nil, fmt.Errorf("ext4: block size 2^%d", 10+logBS)
	}
	bs := int64(1024) << logBS
	incompat := le32(sb, 0x60)
	if incompat&ext4IncompatMetaBG != 0 {
		return nil, fmt.Errorf("ext4: meta_bg")
	}
	blocks := le32(sb, 0x04)
	descSize := int64(32)
	if incompat&ext4Incompat64Bit != 0 {
		blocks |= le32(sb, 0x150) << 32
		if ds := int64(le16(sb, 0xFE)); ds >= 64 {
			descSize = ds
		}
	}
	first := int64(le32(sb, 0x14))
	perGroup := int64(le32(sb, 0x20))
	inodesPerGroup := int64(le32(sb, 0x28))
	inodeSize := int64(le16(sb, 0x58))
	if perGroup <= 0 || inodeSize < 128 || int64(blocks) <= first || int64(blocks)*bs > size+bs {
		return nil, fmt.Errorf("ext4: bad superblock")
	}
	groups := (int64(blocks) - first + perGroup - 1) / perGroup
	g := &ext4Geom{size: size, bs: bs, inodeSize: inodeSize, gdtOff: (first + 1) * bs, gdtLen: groups * descSize}
	if g.gdtOff+g.gdtLen > size {
		return nil, fmt.Errorf("ext4: descriptors past the image")
	}
	gdt := make([]byte, g.gdtLen)
	if err := read(g.gdtOff, gdt); err != nil {
		return nil, err
	}
	g.groups = make([]ext4Group, groups)
	for i := range g.groups {
		e := gdt[int64(i)*descSize:]
		bb, ib, it := le32(e, 0x0), le32(e, 0x4), le32(e, 0x8)
		unused := int64(le16(e, 0x1C))
		if descSize >= 64 {
			bb |= le32(e, 0x20) << 32
			ib |= le32(e, 0x24) << 32
			it |= le32(e, 0x28) << 32
			unused |= int64(le16(e, 0x32)) << 16
		}
		gr := ext4Group{blockBitmap: int64(bb), inodeBitmap: int64(ib), inodeTable: int64(it)}
		if le16(e, 0x12)&ext4BGInodeUninit == 0 {
			gr.usedInodes = min(max(inodesPerGroup-unused, 0), inodesPerGroup)
		}
		g.groups[i] = gr
	}
	return g, nil
}

// blockSet collects image blocks, bounded by ext4MaxMetaBlocks.
type blockSet map[int64]bool

func (s blockSet) addRange(size, byteOff, n int64) {
	if n <= 0 || byteOff < 0 || byteOff >= size {
		return
	}
	for b := byteOff / BlockSize; b <= (min(byteOff+n, size)-1)/BlockSize && len(s) < ext4MaxMetaBlocks; b++ {
		s[b] = true
	}
}

func (s blockSet) sorted() []int64 {
	out := make([]int64, 0, len(s))
	for b := range s {
		out = append(out, b)
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// metaBlocks is block 0 (superblock), the descriptor table, every group's
// block and inode bitmaps and the used part of every inode table, sorted.
func (g *ext4Geom) metaBlocks() []int64 {
	s := blockSet{0: true}
	s.addRange(g.size, g.gdtOff, g.gdtLen)
	for _, gr := range g.groups {
		s.addRange(g.size, gr.blockBitmap*g.bs, g.bs)
		s.addRange(g.size, gr.inodeBitmap*g.bs, g.bs)
		s.addRange(g.size, gr.inodeTable*g.bs, gr.usedInodes*g.inodeSize)
	}
	return s.sorted()
}

// tableBlocks is the image blocks holding the used part of the inode tables:
// what dirBlocks reads.
func (g *ext4Geom) tableBlocks() []int64 {
	s := blockSet{}
	for _, gr := range g.groups {
		s.addRange(g.size, gr.inodeTable*g.bs, gr.usedInodes*g.inodeSize)
	}
	return s.sorted()
}

// dirBlocks scans the used inode tables for directories and returns the
// image blocks holding their contents and their extent trees, sorted. It
// reads the tables with up to parallel groups at a time, so call it once the
// tables are local (or accept that it fetches them). A group it cannot read
// is skipped; the error is the first such failure.
func (g *ext4Geom) dirBlocks(ctx context.Context, read func(off int64, p []byte) error, parallel int) ([]int64, error) {
	var (
		mu      sync.Mutex
		set     = blockSet{}
		firstEr error
		next    atomic.Int64
		wg      sync.WaitGroup
	)
	add := func(fsBlock, n int64) {
		mu.Lock()
		set.addRange(g.size, fsBlock*g.bs, n*g.bs)
		mu.Unlock()
	}
	full := func() bool {
		mu.Lock()
		defer mu.Unlock()
		return len(set) >= ext4MaxMetaBlocks
	}
	fail := func(err error) {
		mu.Lock()
		if firstEr == nil {
			firstEr = err
		}
		mu.Unlock()
	}
	for w := 0; w < max(1, parallel); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var tbl []byte
			for {
				i := next.Add(1) - 1
				if i >= int64(len(g.groups)) || ctx.Err() != nil || full() {
					return
				}
				gr := g.groups[i]
				n := gr.usedInodes * g.inodeSize
				if n <= 0 || gr.inodeTable*g.bs+n > g.size {
					continue
				}
				if int64(cap(tbl)) < n {
					tbl = make([]byte, n)
				}
				tbl = tbl[:n]
				if err := read(gr.inodeTable*g.bs, tbl); err != nil {
					fail(err)
					continue
				}
				for off := int64(0); off+g.inodeSize <= n; off += g.inodeSize {
					ino := tbl[off : off+g.inodeSize]
					if binary.LittleEndian.Uint16(ino[0x0:])&0xF000 != ext4ModeDir || binary.LittleEndian.Uint16(ino[0x1A:]) == 0 {
						continue
					}
					flags := binary.LittleEndian.Uint32(ino[0x20:])
					iblock := ino[0x28 : 0x28+60]
					switch {
					case flags&ext4InodeInlineData != 0:
					case flags&ext4InodeExtents != 0:
						if err := g.walkExtents(read, iblock, ext4ExtentMaxDepth, add); err != nil {
							fail(err)
						}
					default: // block map: the direct blocks (a directory past 12 blocks is rare here)
						for k := 0; k < 12; k++ {
							if b := int64(binary.LittleEndian.Uint32(iblock[4*k:])); b > 0 {
								add(b, 1)
							}
						}
					}
				}
			}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return set.sorted(), firstEr
}

// walkExtents adds the blocks an extent tree node maps, and its index and
// leaf blocks, reading child nodes through read.
func (g *ext4Geom) walkExtents(read func(off int64, p []byte) error, node []byte, depthLeft int, add func(fsBlock, n int64)) error {
	if len(node) < 12 || binary.LittleEndian.Uint16(node[0:]) != ext4ExtentMagic {
		return nil
	}
	entries := int(binary.LittleEndian.Uint16(node[2:]))
	depth := int(binary.LittleEndian.Uint16(node[6:]))
	if depth > depthLeft {
		return fmt.Errorf("ext4: extent tree deeper than %d", ext4ExtentMaxDepth)
	}
	var child []byte
	for k := 0; k < entries && 12+12*(k+1) <= len(node); k++ {
		e := node[12+12*k:]
		if depth == 0 {
			n := int64(binary.LittleEndian.Uint16(e[4:]))
			if n > 32768 { // unwritten extent
				n -= 32768
			}
			start := int64(binary.LittleEndian.Uint16(e[6:]))<<32 | int64(binary.LittleEndian.Uint32(e[8:]))
			add(start, n)
			continue
		}
		leaf := int64(binary.LittleEndian.Uint16(e[8:]))<<32 | int64(binary.LittleEndian.Uint32(e[4:]))
		if leaf <= 0 || (leaf+1)*g.bs > g.size {
			continue
		}
		add(leaf, 1)
		if child == nil {
			child = make([]byte, g.bs)
		}
		if err := read(leaf*g.bs, child); err != nil {
			return err
		}
		if err := g.walkExtents(read, child, depth-1, add); err != nil {
			return err
		}
	}
	return nil
}

// ext4MetaBlocks returns the 1 MiB image blocks that hold ext4 metadata
// (ext4Geom.metaBlocks). An image that is not ext4 returns just block 0 and
// an error.
func ext4MetaBlocks(read func(off int64, p []byte) error, size int64) ([]int64, error) {
	g, err := readExt4Geom(read, size)
	if err != nil {
		return []int64{0}, err
	}
	return g.metaBlocks(), nil
}
