package volimg

import (
	"encoding/binary"
	"sort"
)

// rawInodes reads inodes straight off the image's inode tables, for the
// blocks an inode holds that pt-volfs does not report: a directory's or a
// slow symlink's, an extent tree's nodes, an xattr block, and every block of
// an inode in use with no link (an unlinked file still open, an O_TMPFILE).
// It keeps the last inode-table block it read: callers go in inode order.
type rawInodes struct {
	img       ImageIO
	g         Geometry
	bs        uint64
	blk       uint64
	buf, node []byte
	ok        bool
	nodes     int // extent tree nodes read, against maxRawNodes
}

// maxRawNodes bounds the extent tree nodes one delta reads off the image to
// account for dirty blocks. Past it, an inode's deeper nodes go unread and
// whatever they hold stays unaccounted for (the base index is then read for
// its owners; nothing is missed).
const maxRawNodes = 1 << 16

func newRawInodes(img ImageIO, g Geometry) *rawInodes {
	return &rawInodes{img: img, g: g, bs: uint64(g.BlockSize)}
}

// inode returns ino's on-disk inode, nil when it cannot be read.
func (r *rawInodes) inode(ino uint32) []byte {
	if ino == 0 || r.g.InodesPerGroup == 0 || r.g.InodeSize < 128 || r.bs == 0 {
		return nil
	}
	grp := uint64(ino-1) / uint64(r.g.InodesPerGroup)
	if grp >= uint64(len(r.g.ItableLoc)) || r.g.ItableLoc[grp] == 0 {
		return nil
	}
	off := r.g.ItableLoc[grp]*r.bs + uint64(ino-1)%uint64(r.g.InodesPerGroup)*uint64(r.g.InodeSize)
	blk := off / r.bs
	if !r.ok || r.blk != blk {
		if r.buf == nil {
			r.buf = make([]byte, r.bs)
		}
		r.ok = false
		if _, err := r.img.ReadAt(r.buf, int64(blk*r.bs)); err != nil {
			return nil
		}
		r.blk, r.ok = blk, true
	}
	in := off % r.bs
	if in+128 > r.bs {
		return nil
	}
	return r.buf[in : in+128]
}

const (
	inodeExtentsFL = 0x80000
	inodeInlineFL  = 0x10000000
	modeTypeMask   = 0o170000
	modeSymlink    = 0o120000
)

// blocks calls fn with each block range ino holds: data, extent tree nodes,
// its xattr block. Nothing for a free inode.
func (r *rawInodes) blocks(ino uint32, fn func(lo, hi uint64)) {
	raw := r.inode(ino)
	if raw == nil {
		return
	}
	le := binary.LittleEndian
	mode := le.Uint16(raw[0:])
	if mode == 0 {
		return
	}
	acl := uint64(le.Uint32(raw[104:])) | uint64(le.Uint16(raw[118:]))<<32
	flags := le.Uint32(raw[32:])
	nblocks := le.Uint32(raw[28:])
	var iblock [60]byte
	copy(iblock[:], raw[40:100]) // raw is the cached block's: copied before a node read reuses it
	if acl != 0 {
		fn(acl, acl+1)
	}
	switch {
	case flags&inodeInlineFL != 0:
	case flags&inodeExtentsFL != 0:
		r.extents(iblock[:], 5, fn)
	case nblocks == 0 || uint32(mode)&modeTypeMask == modeSymlink && le.Uint32(raw[4:]) < 60:
		// No blocks, or a fast symlink: i_block holds its target.
	default:
		// Block-mapped: the direct blocks and the indirect blocks
		// themselves (what they map is left unread).
		for i := 0; i < 15; i++ {
			if b := uint64(le.Uint32(iblock[4*i:])); b != 0 {
				fn(b, b+1)
			}
		}
	}
}

// extents walks one extent tree node (the inode's i_block, or a node block).
func (r *rawInodes) extents(n []byte, depth int, fn func(lo, hi uint64)) {
	le := binary.LittleEndian
	if len(n) < 12 || le.Uint16(n[0:]) != 0xF30A {
		return
	}
	cnt := int(le.Uint16(n[2:]))
	if max := (len(n) - 12) / 12; cnt > max {
		cnt = max
	}
	if le.Uint16(n[6:]) == 0 {
		for i := 0; i < cnt; i++ {
			e := n[12+12*i:]
			l := uint64(le.Uint16(e[4:]))
			if l > 32768 {
				l -= 32768 // unwritten
			}
			start := uint64(le.Uint16(e[6:]))<<32 | uint64(le.Uint32(e[8:]))
			if l > 0 {
				fn(start, start+l)
			}
		}
		return
	}
	if depth == 0 {
		return
	}
	var kids []uint64
	for i := 0; i < cnt; i++ {
		e := n[12+12*i:]
		kids = append(kids, uint64(le.Uint16(e[8:]))<<32|uint64(le.Uint32(e[4:])))
	}
	for _, b := range kids {
		if b == 0 {
			continue
		}
		fn(b, b+1)
		if r.nodes >= maxRawNodes {
			continue
		}
		r.nodes++
		buf := make([]byte, r.bs)
		if _, err := r.img.ReadAt(buf, int64(b*r.bs)); err != nil {
			continue
		}
		r.extents(buf, depth-1, fn)
	}
}

// orphanInodes lists the inodes in use with no link that the superblock's
// orphan list and the orphan file name, bounded.
func orphanInodes(img ImageIO, r *rawInodes, orphanFile *Entry) []uint32 {
	const maxOrphans = 1 << 16
	sb := make([]byte, 1024)
	if _, err := img.ReadAt(sb, 1024); err != nil {
		return nil
	}
	le := binary.LittleEndian
	if le.Uint16(sb[56:]) != 0xEF53 {
		return nil
	}
	seen := map[uint32]bool{}
	var out []uint32
	// s_last_orphan, then each orphan's i_dtime is the next.
	for ino := le.Uint32(sb[232:]); ino != 0 && !seen[ino] && len(out) < maxOrphans; {
		seen[ino] = true
		out = append(out, ino)
		raw := r.inode(ino)
		if raw == nil {
			break
		}
		ino = le.Uint32(raw[20:])
	}
	if orphanFile != nil && r.bs >= 16 {
		buf := make([]byte, r.bs)
		for _, x := range orphanFile.Extents {
			for off := uint64(0); off+r.bs <= x.Len && len(out) < maxOrphans; off += r.bs {
				if _, err := img.ReadAt(buf, int64(x.ImageOff+off)); err != nil {
					break
				}
				if le.Uint32(buf[r.bs-8:]) != 0x0b10ca04 {
					continue
				}
				for i := uint64(0); i+4 <= r.bs-8; i += 4 {
					if ino := le.Uint32(buf[i:]); ino != 0 && !seen[ino] {
						seen[ino] = true
						out = append(out, ino)
					}
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i] < out[j] })
	return out
}

// unowned returns the blocks of maybe (sorted) that none of inos holds.
func (r *rawInodes) unowned(maybe []uint64, inos []uint32) []uint64 {
	held := make([]bool, len(maybe))
	left := len(maybe)
	for _, ino := range inos {
		if left == 0 {
			break
		}
		r.blocks(ino, func(lo, hi uint64) {
			for i := sort.Search(len(maybe), func(i int) bool { return maybe[i] >= lo }); i < len(maybe) && maybe[i] < hi; i++ {
				if !held[i] {
					held[i] = true
					left--
				}
			}
		})
	}
	var out []uint64
	for i, b := range maybe {
		if !held[i] {
			out = append(out, b)
		}
	}
	return out
}

// holders returns which of inos (sorted) hold a block of maybe (sorted),
// reading them only until every block of maybe is held.
func (r *rawInodes) holders(maybe []uint64, inos []uint32) map[uint32]bool {
	out := map[uint32]bool{}
	held := make([]bool, len(maybe))
	left := len(maybe)
	for _, ino := range inos {
		if left == 0 {
			break
		}
		r.blocks(ino, func(lo, hi uint64) {
			for i := sort.Search(len(maybe), func(i int) bool { return maybe[i] >= lo }); i < len(maybe) && maybe[i] < hi; i++ {
				out[ino] = true
				if !held[i] {
					held[i] = true
					left--
				}
			}
		})
	}
	return out
}
