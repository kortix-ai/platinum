package vold

// ext4 geometry: where a volume's filesystem keeps its metadata, in 1 MiB
// image blocks. The prewarm pulls these first, and a mount's cold read that
// lands in one of them fetches its neighbours too (metaprefetch.go): a walk
// of the tree (dockerd and BuildKit setup, `find`, a package manager's scan)
// reads inode tables, bitmaps and directory blocks in an order no
// sequential-readahead heuristic sees.

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"hash/crc32"
	"sort"
	"sync"
	"sync/atomic"
)

// ext4 on-disk constants (fs/ext4/ext4.h).
const (
	ext4Magic           = 0xEF53
	ext4Incompat64Bit   = 0x80
	ext4IncompatMetaBG  = 0x10
	ext4IncompatRecover = 0x4
	ext4BGInodeUninit   = 0x1
	ext4BGBlockUninit   = 0x2
	ext4MaxMetaBlocks   = 1 << 16 // 64 GiB of metadata blocks: never in practice
	// The image is written by the guest, so the geometry is untrusted: a
	// filesystem with more groups or a larger descriptor table than these
	// (128 TiB of 4 KiB blocks has 1M groups, 64 MiB of descriptors; past
	// 40 TiB mkempty makes clusters, and at most 2^18 groups, whatever the
	// size) is refused rather than allocated for.
	ext4MaxGroups = 1 << 20
	ext4MaxGDT    = 64 << 20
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

// bigalloc: block bitmaps of one bit a cluster of 2^n blocks.
const (
	ext4RoCompatBigalloc = 0x200
	// ext4MaxClusterBits: the most blocks a cluster holds, as a power of
	// two (mke2fs's own limit).
	ext4MaxClusterBits = 16
)

// ext4Group is one block group's metadata, in filesystem blocks.
type ext4Group struct {
	blockBitmap, inodeBitmap, inodeTable int64
	usedInodes                           int64 // 0 when the group's inodes are uninitialised
	// blockUninit: the group's block bitmap is not initialised on disk
	// (EXT4_BG_BLOCK_UNINIT): no block of the group is in use but its own
	// metadata.
	blockUninit bool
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
	first     int64 // the first data block (group 0 starts there)
	perGroup  int64 // blocks per group
	// cluster: filesystem blocks per allocation cluster (1 but for bigalloc,
	// whose block bitmaps hold one bit a cluster).
	cluster int64
	// inodesPerGroup sizes each group's whole inode table.
	inodesPerGroup int64
	// journal: the internal journal's extents, in filesystem blocks, from
	// the superblock's copy of the journal inode's extent root (none when
	// that copy is absent or is not a single-level extent tree).
	journal [][2]int64 // {start, length}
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
	cluster := int64(1)
	if le32(sb, 0x64)&ext4RoCompatBigalloc != 0 {
		lc := le32(sb, 0x1C)
		if lc < logBS || lc-logBS > ext4MaxClusterBits {
			return nil, fmt.Errorf("ext4: cluster size 2^%d", 10+lc)
		}
		cluster = int64(1) << (lc - logBS)
	}
	pow2 := func(v int64) bool { return v > 0 && v&(v-1) == 0 }
	// The kernel's own checks (ext4_fill_super), plus mke2fs's floor on the
	// group size: every allocation below is sized from these.
	if perGroup < ext4MinPerGroup || perGroup > 8*bs*cluster || perGroup%cluster != 0 || inodesPerGroup <= 0 || inodesPerGroup > 8*bs ||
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
	g := &ext4Geom{size: size, bs: bs, inodeSize: inodeSize, gdtOff: (first + 1) * bs, gdtLen: groups * descSize, first: first, perGroup: perGroup,
		cluster: cluster, inodesPerGroup: inodesPerGroup}
	// s_jnl_backup_type 1 (EXT3_JNL_BACKUP_BLOCKS): s_jnl_blocks holds the
	// journal inode's i_block, here an extent root.
	if sb[0xFD] == 1 && le32(sb, 0xE0) != 0 {
		root := sb[0x10C : 0x10C+60]
		if le16(root, 0) == ext4ExtentMagic && le16(root, 6) == 0 {
			for k := 0; k < min(int(le16(root, 2)), 4); k++ {
				e := root[12+12*k:]
				n := int64(le16(e, 4))
				if n > 32768 {
					n -= 32768
				}
				start := int64(le16(e, 6))<<32 | int64(le32(e, 8))
				g.journal = append(g.journal, [2]int64{start, n})
			}
		}
	}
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
		gr := ext4Group{blockBitmap: int64(bb), inodeBitmap: int64(ib), inodeTable: int64(it), blockUninit: le16(e, 0x12)&ext4BGBlockUninit != 0}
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

// dataBlocks returns the image blocks holding at least one filesystem block
// in use (by the groups' block bitmaps) that is not fixed metadata, sorted:
// what a read of every file can touch. Fixed metadata is the internal
// journal, the bitmaps and the whole inode tables, which the bitmaps mark
// in use from mkfs on: on a 100 GiB filesystem the tables alone are 1.6 GiB
// "in use" whatever the files hold (their used part is in metaBlocks). It
// reads one bitmap per group, so call it once the bitmaps are local
// (metaBlocks has them). A group whose bitmap is uninitialised holds only
// its own metadata. Past limit blocks it stops and reports false.
func (g *ext4Geom) dataBlocks(ctx context.Context, read func(off int64, p []byte) error, limit int) ([]int64, bool, error) {
	fsBlocks := g.size / g.bs
	perImg := BlockSize / g.bs // filesystem blocks per image block
	if perImg < 1 {
		return nil, false, fmt.Errorf("ext4: block size %d", g.bs)
	}
	fixed := g.fixedExtents()
	// skipFixed returns the end of the fixed extent holding fsb, or 0.
	skipFixed := func(fsb int64) int64 {
		k := sort.Search(len(fixed), func(k int) bool { return fixed[k][0]+fixed[k][1] > fsb })
		if k < len(fixed) && fixed[k][0] <= fsb {
			return fixed[k][0] + fixed[k][1]
		}
		return 0
	}
	set := blockSet{}
	bm := make([]byte, g.bs)
	for i, gr := range g.groups {
		if err := ctx.Err(); err != nil {
			return nil, false, err
		}
		start := g.first + int64(i)*g.perGroup
		n := min(g.perGroup, fsBlocks-start)
		if gr.blockUninit || n <= 0 || gr.blockBitmap <= 0 || (gr.blockBitmap+1)*g.bs > g.size {
			continue
		}
		if err := read(gr.blockBitmap*g.bs, bm); err != nil {
			return nil, false, err
		}
		// One bit a cluster (a block but for bigalloc): bit j is blocks
		// [start+j*c, start+(j+1)*c).
		c := max(g.cluster, 1)
		for j := int64(0); j*c < n; j++ {
			if j&7 == 0 && bm[j>>3] == 0 {
				j += 7
				continue
			}
			if bm[j>>3]&(1<<(j&7)) == 0 {
				continue
			}
			fsb := start + j*c
			if end := skipFixed(fsb); end > 0 {
				j = (end-start+c-1)/c - 1
				continue
			}
			for ib := fsb / perImg; ib <= (min(fsb+c, fsBlocks)-1)/perImg; ib++ {
				set[ib] = true
			}
			if len(set) > limit {
				return nil, false, nil
			}
			last := (min(fsb+c, fsBlocks) - 1) / perImg
			j = ((last+1)*perImg-start+c-1)/c - 1 // the rest of this image block
		}
	}
	return set.sorted(), true, nil
}

// fixedExtents is the filesystem's fixed metadata as sorted, merged
// {start, length} extents of filesystem blocks: the journal, every group's
// bitmaps and its whole inode table.
func (g *ext4Geom) fixedExtents() [][2]int64 {
	tableLen := (g.inodesPerGroup*g.inodeSize + g.bs - 1) / g.bs
	es := append([][2]int64(nil), g.journal...)
	for _, gr := range g.groups {
		es = append(es, [2]int64{gr.blockBitmap, 1}, [2]int64{gr.inodeBitmap, 1})
		if tableLen > 0 {
			es = append(es, [2]int64{gr.inodeTable, tableLen})
		}
	}
	sort.Slice(es, func(i, j int) bool { return es[i][0] < es[j][0] })
	out := es[:0]
	for _, e := range es {
		if e[0] <= 0 || e[1] <= 0 {
			continue
		}
		if n := len(out); n > 0 && e[0] <= out[n-1][0]+out[n-1][1] {
			out[n-1][1] = max(out[n-1][1], e[0]+e[1]-out[n-1][0])
			continue
		}
		out = append(out, e)
	}
	return out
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

// jbd2 on-disk format (include/linux/jbd2.h): big-endian, one journal block
// per 4 KiB unit on a volume's 4 KiB ext4.
const (
	jbd2Magic        = 0xC03B3998
	jbd2Descriptor   = 1
	jbd2Commit       = 2
	jbd2SuperV1      = 3
	jbd2SuperV2      = 4
	jbd2Incompat64   = 0x2
	jbd2IncompatCsV3 = 0x10
	jbd2TagEscape    = 0x1
	jbd2TagSameUUID  = 0x2
	jbd2TagLast      = 0x8
	jbd2SuperSize    = 1024 // sizeof(journal_superblock_t), what its checksum covers
)

var crc32cTable = crc32.MakeTable(crc32.Castagnoli)

// jbd2Csum is the kernel's jbd2_chksum: crc32c from seed, with no inversion
// on either side.
func jbd2Csum(seed uint32, p []byte) uint32 { return ^crc32.Update(^seed, crc32cTable, p) }

func be32(b []byte, off int) uint32 { return binary.BigEndian.Uint32(b[off:]) }

// isJbd2Super reports whether b starts with a jbd2 journal superblock header.
func isJbd2Super(b []byte) bool {
	return len(b) >= 8 && be32(b, 0) == jbd2Magic && (be32(b, 4) == jbd2SuperV1 || be32(b, 4) == jbd2SuperV2)
}

// journalLogsOnlySuper reports whether units (unit index to its 4 KiB
// contents; never unit 0, the primary superblock's home) are all journal
// bookkeeping of an ext4 that changed no file: its journal superblock and
// jbd2 transactions that log nothing but filesystem block 0, the superblock,
// each copy of which differs from ref (the committed block 0) in bookkeeping
// fields alone (ext4SuperBookkeepingOnly).
//
// That is what a mount leaves: the first open of a file after it records the
// mount point in the superblock (ext4_sample_last_mounted) through the
// journal, so a read-only use of a writable mount wrote the journal
// superblock, a descriptor, a copy of the superblock and a commit block. A
// guest's real change (a file, a directory, an inode, a bitmap, a label)
// logs or writes some other block and is never this.
//
// Everything is checked, not guessed from a header: the journal superblock,
// every descriptor and commit block and every logged copy must carry the
// journal's own crc32c (journal_checksum_v3, which every metadata_csum ext4
// has), every block must sit inside that journal, at the place its
// descriptor gives, and each commit must close a transaction one of the
// descriptors opened. A journal without v3 checksums, a journal that wraps
// within a transaction, or anything left over reads as a real change.
func journalLogsOnlySuper(units map[int64][]byte, ref []byte) bool {
	jsb := int64(-1)
	descs, commits, rest := map[int64][]byte{}, map[int64][]byte{}, map[int64][]byte{}
	for u, b := range units {
		if u <= 0 || len(b) != UnitSize {
			return false
		}
		if be32(b, 0) != jbd2Magic {
			rest[u] = b
			continue
		}
		switch be32(b, 4) {
		case jbd2SuperV1, jbd2SuperV2:
			if jsb >= 0 {
				return false
			}
			jsb = u
		case jbd2Descriptor:
			descs[u] = b
		case jbd2Commit:
			commits[u] = b
		default: // a revoke block, or a type this does not know
			return false
		}
	}
	if len(descs) == 0 && len(commits) == 0 && len(rest) == 0 {
		return true // the superblock, the journal superblock, or both
	}
	if jsb < 0 {
		return false
	}
	sb := units[jsb]
	incompat := be32(sb, 0x28)
	maxlen := int64(be32(sb, 0x10))
	if be32(sb, 0x0C) != UnitSize || incompat&jbd2IncompatCsV3 == 0 || maxlen <= 1 {
		return false
	}
	sum := append([]byte(nil), sb[:jbd2SuperSize]...)
	binary.BigEndian.PutUint32(sum[0xFC:], 0)
	if jbd2Csum(^uint32(0), sum) != be32(sb, 0xFC) {
		return false
	}
	seed := jbd2Csum(^uint32(0), sb[0x30:0x40])
	inJournal := func(u int64) bool { return u > jsb && u < jsb+maxlen }
	// blockSum is the checksum of a descriptor or commit block, computed
	// with its own checksum field (at off) zeroed.
	blockSum := func(b []byte, off int) uint32 {
		c := append([]byte(nil), b...)
		binary.BigEndian.PutUint32(c[off:], 0)
		return jbd2Csum(seed, c)
	}
	opened := map[uint32]bool{}
	for d, b := range descs {
		if !inJournal(d) || blockSum(b, UnitSize-4) != be32(b, UnitSize-4) {
			return false
		}
		seq := be32(b, 8)
		opened[seq] = true
		var seqb [4]byte
		binary.BigEndian.PutUint32(seqb[:], seq)
		tagSeed := jbd2Csum(seed, seqb[:])
		last := false
		for off, k := 12, int64(0); !last; k++ {
			if off+16 > UnitSize-4 {
				return false // no last tag: not a descriptor this reads
			}
			nr := uint64(be32(b, off))
			if incompat&jbd2Incompat64 != 0 {
				nr |= uint64(be32(b, off+8)) << 32
			}
			flags := be32(b, off+4)
			if nr != 0 || flags&jbd2TagEscape != 0 {
				return false
			}
			data := d + 1 + k
			if !inJournal(data) {
				return false
			}
			if p, ok := rest[data]; ok {
				if jbd2Csum(tagSeed, p) != be32(b, off+12) || !ext4SuperBookkeepingOnly(ref, p) {
					return false
				}
				delete(rest, data)
			}
			last = flags&jbd2TagLast != 0
			off += 16
			if flags&jbd2TagSameUUID == 0 {
				off += 16
			}
		}
	}
	for c, b := range commits {
		if !inJournal(c) || !opened[be32(b, 8)] || blockSum(b, 16) != be32(b, 16) {
			return false
		}
	}
	return len(rest) == 0
}

// ext4SuperBookkeeping are the superblock fields (offset, length; struct
// ext4_super_block) a mount, a freeze, a thaw or an unmount rewrites with no
// file changing: free counts, mount and write times, the mount count, the
// last-mounted path, the lifetime write count and the checksum over them.
// Every other field, the state, the error count and records, the features,
// the orphan list and the label among them, is a change of the filesystem.
var ext4SuperBookkeeping = [][2]int{
	{0x0C, 4},  // s_free_blocks_count_lo
	{0x10, 4},  // s_free_inodes_count
	{0x2C, 4},  // s_mtime
	{0x30, 4},  // s_wtime
	{0x34, 2},  // s_mnt_count
	{0x88, 64}, // s_last_mounted
	{0x158, 4}, // s_free_blocks_count_hi
	{0x178, 8}, // s_kbytes_written
	{0x274, 2}, // s_wtime_hi, s_mtime_hi
	{0x3FC, 4}, // s_checksum
}

// ext4SuperBookkeepingOnly reports whether cur, a 4 KiB block 0, is ref
// with only bookkeeping fields of its superblock (at 1024) changed.
func ext4SuperBookkeepingOnly(ref, cur []byte) bool {
	if len(ref) != UnitSize || len(cur) != UnitSize {
		return false
	}
	a, b := bytes.Clone(ref), bytes.Clone(cur)
	for _, f := range ext4SuperBookkeeping {
		clear(a[1024+f[0] : 1024+f[0]+f[1]])
		clear(b[1024+f[0] : 1024+f[0]+f[1]])
	}
	// INCOMPAT_RECOVER: set by every mount of a journaled ext4, cleared by
	// a freeze or an unmount.
	a[1024+0x60] &^= ext4IncompatRecover
	b[1024+0x60] &^= ext4IncompatRecover
	return bytes.Equal(a, b)
}
