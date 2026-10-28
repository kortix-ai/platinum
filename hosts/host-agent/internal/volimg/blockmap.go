package volimg

import (
	"encoding/binary"
)

// blockMap answers whether an fs block is in use, from the image's own block
// bitmaps. It reads the superblock once and a group's descriptor and bitmap
// the first time a block of that group is asked about.
//
// It errs one way only: a block it cannot vouch for (a group whose bitmap is
// not initialised, a descriptor or bitmap outside the image, a layout it does
// not know) is reported in use, so a caller that skips free blocks skips
// nothing it should have read.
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
	bitmaps     map[uint64][]byte // group -> bitmap; nil: every block counts as used
}

// ext4 superblock feature bits blockMap reads.
const (
	compatSparseSuper2 = 0x200
	incompatMetaBG     = 0x10
	incompat64Bit      = 0x80
	roCompatSparse     = 0x1
	bgBlockUninit      = 0x2
)

func newBlockMap(img ImageIO, blockSize uint32) *blockMap {
	m := &blockMap{img: img, bitmaps: map[uint64][]byte{}}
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
	if m.perGroup == 0 || m.perGroup > 8*m.bs || m.descSize < 32 || m.descSize > m.bs || m.descSize&(m.descSize-1) != 0 {
		return m
	}
	m.descPerBlk = m.bs / m.descSize
	m.metaBG = incompat&incompatMetaBG != 0
	m.firstMetaBG = uint64(le.Uint32(sb[260:]))
	m.sparse = ro&roCompatSparse != 0
	m.sparse2 = compat&compatSparseSuper2 != 0
	m.backups = [2]uint64{uint64(le.Uint32(sb[588:])), uint64(le.Uint32(sb[592:]))}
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

// bitmap returns group g's block bitmap, nil when it cannot be trusted.
func (m *blockMap) bitmap(g uint64) []byte {
	if bm, ok := m.bitmaps[g]; ok {
		return bm
	}
	m.bitmaps[g] = nil
	desc := make([]byte, m.descSize)
	db := m.descBlock(g)
	if db >= m.blocks {
		return nil
	}
	if _, err := m.img.ReadAt(desc, int64(db*m.bs+(g%m.descPerBlk)*m.descSize)); err != nil {
		return nil
	}
	le := binary.LittleEndian
	if le.Uint16(desc[18:])&bgBlockUninit != 0 {
		return nil
	}
	loc := uint64(le.Uint32(desc[0:]))
	if m.descSize >= 64 {
		loc |= uint64(le.Uint32(desc[32:])) << 32
	}
	if loc == 0 || loc >= m.blocks {
		return nil
	}
	bm := make([]byte, m.bs)
	if _, err := m.img.ReadAt(bm, int64(loc*m.bs)); err != nil {
		return nil
	}
	m.bitmaps[g] = bm
	return bm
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
