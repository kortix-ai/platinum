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
	"errors"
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
	// The image is written by the guest, so the geometry is untrusted: a
	// filesystem with more groups or a larger descriptor table than these
	// (16 TiB of 4 KiB blocks has 131072 groups, 8 MiB of descriptors) is
	// refused rather than allocated for.
	ext4MaxGroups = 1 << 18
	ext4MaxGDT    = 16 << 20
	// ext4MinPerGroup is the fewest blocks per group mke2fs makes.
	ext4MinPerGroup = 256
	// The directory scan reads at most this many extent tree nodes per
	// directory, and per scan; a crafted tree stops there.
	ext4MaxNodesPerDir  = 1024
	ext4MaxNodesPerScan = 1 << 16
	// ext4TableChunk is how much of an inode table the scan reads at once.
	ext4TableChunk = 1 << 20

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
	size           int64 // image bytes
	bs             int64 // filesystem block size
	inodeSize      int64
	inodesPerGroup int64
	gdtOff         int64
	gdtLen         int64
	groups         []ext4Group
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
	pow2 := func(v int64) bool { return v > 0 && v&(v-1) == 0 }
	// The kernel's own checks (ext4_fill_super), plus mke2fs's floor on the
	// group size: every allocation below is sized from these.
	if perGroup < ext4MinPerGroup || perGroup > 8*bs || inodesPerGroup <= 0 || inodesPerGroup > 8*bs ||
		!pow2(inodeSize) || inodeSize < 128 || inodeSize > bs ||
		int64(blocks) <= first || int64(blocks) > (size+bs)/bs {
		return nil, fmt.Errorf("ext4: bad superblock")
	}
	if incompat&ext4Incompat64Bit != 0 && (!pow2(descSize) || descSize > 1024) {
		return nil, fmt.Errorf("ext4: bad descriptor size %d", descSize)
	}
	groups := (int64(blocks) - first + perGroup - 1) / perGroup
	if groups > ext4MaxGroups || groups*descSize > ext4MaxGDT {
		return nil, fmt.Errorf("ext4: %d groups", groups)
	}
	if ic := int64(le32(sb, 0x00)); ic != groups*inodesPerGroup {
		return nil, fmt.Errorf("ext4: inode count %d is not %d groups of %d", ic, groups, inodesPerGroup)
	}
	g := &ext4Geom{size: size, bs: bs, inodeSize: inodeSize, inodesPerGroup: inodesPerGroup, gdtOff: (first + 1) * bs, gdtLen: groups * descSize}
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
// reads the tables with up to parallel groups at a time, ext4TableChunk at a
// time, so call it once the tables are local (or accept that it fetches
// them). A group it cannot read is skipped; the error is the first such
// failure. A scan past ext4MaxNodesPerScan extent nodes stops with an error.
func (g *ext4Geom) dirBlocks(ctx context.Context, read func(off int64, p []byte) error, parallel int) ([]int64, error) {
	var (
		mu      sync.Mutex
		set     = blockSet{}
		firstEr error
		next    atomic.Int64
		nodes   atomic.Int64 // the scan's extent node budget
		wg      sync.WaitGroup
	)
	nodes.Store(ext4MaxNodesPerScan)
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
	chunk := max(g.inodeSize, ext4TableChunk/g.inodeSize*g.inodeSize)
	for w := 0; w < max(1, parallel); w++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tbl := make([]byte, chunk)
		groups:
			for {
				i := next.Add(1) - 1
				if i >= int64(len(g.groups)) || ctx.Err() != nil || full() || nodes.Load() <= 0 {
					return
				}
				gr := g.groups[i]
				n := gr.usedInodes * g.inodeSize
				if n <= 0 || gr.inodeTable*g.bs+n > g.size {
					continue
				}
				for at := int64(0); at < n; at += chunk {
					if ctx.Err() != nil {
						return
					}
					p := tbl[:min(chunk, n-at)]
					if err := read(gr.inodeTable*g.bs+at, p); err != nil {
						fail(err)
						continue groups
					}
					for off := int64(0); off+g.inodeSize <= int64(len(p)); off += g.inodeSize {
						ino := p[off : off+g.inodeSize]
						if binary.LittleEndian.Uint16(ino[0x0:])&0xF000 != ext4ModeDir || binary.LittleEndian.Uint16(ino[0x1A:]) == 0 {
							continue
						}
						flags := binary.LittleEndian.Uint32(ino[0x20:])
						iblock := ino[0x28 : 0x28+60]
						switch {
						case flags&ext4InodeInlineData != 0:
						case flags&ext4InodeExtents != 0:
							w := extentWalk{g: g, ctx: ctx, read: read, add: add, scan: &nodes, left: ext4MaxNodesPerDir}
							if err := w.walk(iblock, -1); err != nil {
								fail(err)
								if ctx.Err() != nil || nodes.Load() <= 0 {
									return
								}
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
			}
		}()
	}
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return set.sorted(), firstEr
}

// extentWalk walks one directory's extent tree, adding the blocks it maps
// and its index and leaf blocks. The tree comes from the guest: each level
// must be exactly one below its parent, and the walk reads at most left
// nodes for this directory and whatever is left of the scan's budget.
type extentWalk struct {
	g    *ext4Geom
	ctx  context.Context
	read func(off int64, p []byte) error
	add  func(fsBlock, n int64)
	scan *atomic.Int64
	left int
}

var errExtentBudget = errors.New("ext4: extent tree past its read budget")

// walk adds what node maps. want is the depth node must have (-1: the root,
// at most ext4ExtentMaxDepth-1).
func (w *extentWalk) walk(node []byte, want int) error {
	if err := w.ctx.Err(); err != nil {
		return err
	}
	if len(node) < 12 || binary.LittleEndian.Uint16(node[0:]) != ext4ExtentMagic {
		return nil
	}
	entries := int(binary.LittleEndian.Uint16(node[2:]))
	depth := int(binary.LittleEndian.Uint16(node[6:]))
	if (want < 0 && depth >= ext4ExtentMaxDepth) || (want >= 0 && depth != want) {
		return fmt.Errorf("ext4: extent node at depth %d, want %d", depth, want)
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
			w.add(start, n)
			continue
		}
		leaf := int64(binary.LittleEndian.Uint16(e[8:]))<<32 | int64(binary.LittleEndian.Uint32(e[4:]))
		if leaf <= 0 || (leaf+1)*w.g.bs > w.g.size {
			continue
		}
		if w.left--; w.left < 0 || w.scan.Add(-1) < 0 {
			return errExtentBudget
		}
		w.add(leaf, 1)
		if child == nil {
			child = make([]byte, w.g.bs)
		}
		if err := w.read(leaf*w.g.bs, child); err != nil {
			return err
		}
		if err := w.walk(child, depth-1); err != nil {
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
