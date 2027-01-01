package volimg

import (
	"encoding/binary"
	"hash/crc32"
)

// blockMap answers whether an fs block is in use, from the image's own block
// bitmaps. It reads the superblock once and a group's descriptor and bitmap
// the first time a block of that group is asked about.
//
// It errs one way only: a block it cannot vouch for (a group whose bitmap is
// not initialised, a descriptor or bitmap outside the image, a bitmap whose
// checksum does not match, a layout it does not know, bigalloc's bitmaps of
// clusters among them) is reported in use, so a caller that skips free
// blocks skips nothing it should have read.
type blockMap struct {
	img         ImageIO
	ok          bool
	bs          uint64
	firstData   uint64
	perGroup    uint64
	blocks      uint64
	descSize    uint64
	descPerBlk  uint64
	metaBG      bool
	firstMetaBG uint64
	sparse      bool
	sparse2     bool
	backups     [2]uint64
	csum        bool   // metadata_csum: a block bitmap's checksum is checked
	csumSeed    uint32 // the fs's crc32c seed
	cur         uint64 // the group bm is the bitmap of, when curOK
	curOK       bool
	bm          []byte // group cur's bitmap; nil: every block counts as used
	buf         []byte // the one block bm is read into
}

// ext4 superblock feature bits blockMap reads.
const (
	compatSparseSuper2 = 0x200
	incompatMetaBG     = 0x10
	incompat64Bit      = 0x80
	incompatCsumSeed   = 0x2000
	roCompatSparse     = 0x1
	roCompatBigalloc   = 0x200
	roCompatMetaCsum   = 0x400
	bgBlockUninit      = 0x2
)

var castagnoli = crc32.MakeTable(crc32.Castagnoli)

// crc32cRaw is the kernel's crc32c(crc, p): no inversion in or out.
func crc32cRaw(crc uint32, p []byte) uint32 {
	return ^crc32.Update(^crc, castagnoli, p)
}

func newBlockMap(img ImageIO, blockSize uint32) *blockMap {
	m := &blockMap{img: img}
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		return m
	}
	le := binary.LittleEndian
	if le.Uint16(sb[56:]) != 0xEF53 {
		return m
	}
	logBS := le.Uint32(sb[24:])
	if logBS > 6 || uint32(1024)<<logBS != blockSize {
		return m
	}
	m.bs = uint64(blockSize)
	m.firstData = uint64(le.Uint32(sb[20:]))
	m.perGroup = uint64(le.Uint32(sb[32:]))
	compat, incompat, ro := le.Uint32(sb[92:]), le.Uint32(sb[96:]), le.Uint32(sb[100:])
	m.blocks = uint64(le.Uint32(sb[4:]))
	m.descSize = 32
	if incompat&incompat64Bit != 0 {
		m.blocks |= uint64(le.Uint32(sb[336:])) << 32
		m.descSize = uint64(le.Uint16(sb[254:]))
	}
	// Under bigalloc a bitmap bit is a cluster, not a block.
	if ro&roCompatBigalloc != 0 || m.perGroup == 0 || m.perGroup > 8*m.bs || m.descSize < 32 || m.descSize > m.bs || m.descSize&(m.descSize-1) != 0 {
		return m
	}
	m.descPerBlk = m.bs / m.descSize
	m.metaBG = incompat&incompatMetaBG != 0
	m.firstMetaBG = uint64(le.Uint32(sb[260:]))
	m.sparse = ro&roCompatSparse != 0
	m.sparse2 = compat&compatSparseSuper2 != 0
	m.backups = [2]uint64{uint64(le.Uint32(sb[588:])), uint64(le.Uint32(sb[592:]))}
	if ro&roCompatMetaCsum != 0 {
		m.csum = true
		if incompat&incompatCsumSeed != 0 {
			m.csumSeed = le.Uint32(sb[624:])
		} else {
			m.csumSeed = crc32cRaw(^uint32(0), sb[104:120])
		}
	}
	m.ok = true
	return m
}

// hasSuper is ext2fs_bg_has_super: whether group g starts with a superblock
// backup (and so, under meta_bg, its descriptor block comes one after).
func (m *blockMap) hasSuper(g uint64) bool {
	switch {
	case g == 0:
		return true
	case m.sparse2:
		return g == m.backups[0] || g == m.backups[1]
	case g <= 1 || !m.sparse:
		return true
	case g&1 == 0:
		return false
	}
	for _, p := range []uint64{3, 5, 7} {
		n := p
		for n < g {
			n *= p
		}
		if n == g {
			return true
		}
	}
	return false
}

// descBlock is the block holding group g's descriptor
// (ext2fs_descriptor_block_loc2 for the primary copy).
func (m *blockMap) descBlock(g uint64) uint64 {
	gdt := m.firstData + 1
	mg := g / m.descPerBlk
	if !m.metaBG || mg < m.firstMetaBG {
		return gdt + mg
	}
	first := mg * m.descPerBlk
	b := m.firstData + first*m.perGroup
	if m.hasSuper(first) {
		b++
	}
	return b
}

// desc reads group g's descriptor, nil when it is outside the image.
func (m *blockMap) desc(g uint64) []byte {
	desc := make([]byte, m.descSize)
	db := m.descBlock(g)
	if db >= m.blocks {
		return nil
	}
	if _, err := m.img.ReadAt(desc, int64(db*m.bs+(g%m.descPerBlk)*m.descSize)); err != nil {
		return nil
	}
	return desc
}

// loc is the block a descriptor field at lo (and, in a 64-byte descriptor,
// hi) names.
func (m *blockMap) loc(desc []byte, lo, hi int) uint64 {
	le := binary.LittleEndian
	v := uint64(le.Uint32(desc[lo:]))
	if m.descSize >= 64 {
		v |= uint64(le.Uint32(desc[hi:])) << 32
	}
	return v
}

// bitmap returns group g's block bitmap, nil when it cannot be trusted. The
// slice is good until the next call for another group.
func (m *blockMap) bitmap(g uint64) []byte {
	if m.curOK && m.cur == g {
		return m.bm
	}
	m.cur, m.curOK, m.bm = g, true, m.readBitmap(g)
	return m.bm
}

func (m *blockMap) readBitmap(g uint64) []byte {
	desc := m.desc(g)
	if desc == nil {
		return nil
	}
	le := binary.LittleEndian
	if le.Uint16(desc[18:])&bgBlockUninit != 0 {
		return nil
	}
	loc := m.loc(desc, 0, 32)
	if loc == 0 || loc >= m.blocks {
		return nil
	}
	if m.buf == nil {
		m.buf = make([]byte, m.bs)
	}
	bm := m.buf
	if _, err := m.img.ReadAt(bm, int64(loc*m.bs)); err != nil {
		return nil
	}
	// A bitmap read off the wrong block (a descriptor this reads wrong)
	// fails its checksum: the group then counts as in use.
	if m.csum {
		want := uint32(le.Uint16(desc[24:]))
		got := crc32cRaw(m.csumSeed, bm[:m.perGroup/8])
		if m.descSize >= 64 {
			want |= uint32(le.Uint16(desc[56:])) << 16
		} else {
			got &= 0xFFFF
		}
		if got != want {
			return nil
		}
	}
	return bm
}

// metadata returns, as ranges, the blocks every group's descriptor and
// bitmaps live in: blocks a commit dirties when it allocates or frees
// anywhere in a group, and none of them a directory's. nil when the
// layout is not one blockMap reads.
func (m *blockMap) metadata() blockRanges {
	if !m.ok {
		return nil
	}
	groups := (m.blocks - m.firstData + m.perGroup - 1) / m.perGroup
	var r blockRanges
	blk := make([]byte, m.bs)
	for first := uint64(0); first < groups; first += m.descPerBlk {
		// A descriptor block at a time: one read for descPerBlk groups.
		db := m.descBlock(first)
		if db >= m.blocks {
			continue
		}
		if _, err := m.img.ReadAt(blk, int64(db*m.bs)); err != nil {
			continue
		}
		r = append(r, [2]uint64{db, db + 1})
		for g := first; g < min(first+m.descPerBlk, groups); g++ {
			desc := blk[(g-first)*m.descSize:][:m.descSize]
			for _, b := range []uint64{m.loc(desc, 0, 32), m.loc(desc, 4, 36)} {
				if b != 0 && b < m.blocks {
					r = append(r, [2]uint64{b, b + 1})
				}
			}
		}
	}
	r.sort()
	return r
}

// vouched reports whether the bitmaps say for certain whether block b is in
// use (see blockMap: what it cannot vouch for counts as in use).
func (m *blockMap) vouched(b uint64) bool {
	if !m.ok || b < m.firstData || b >= m.blocks {
		return false
	}
	return m.bitmap((b-m.firstData)/m.perGroup) != nil
}

// used reports whether block b is in use (see blockMap for when it guesses).
func (m *blockMap) used(b uint64) bool {
	if !m.ok || b < m.firstData || b >= m.blocks {
		return true
	}
	rel := b - m.firstData
	bm := m.bitmap(rel / m.perGroup)
	if bm == nil {
		return true
	}
	bit := rel % m.perGroup
	return bm[bit/8]&(1<<(bit%8)) != 0
}
