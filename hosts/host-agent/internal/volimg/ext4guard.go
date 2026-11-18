package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
)

// Ext4Guard says, per inode, whether the host may answer for a file's bytes
// by its index entry's extents. The index is pt-volfs's walk through the
// library, which lists a file kept inside its inode (EXT4_INLINE_DATA_FL)
// with its size and no extents, so a read by extents gives zeros; on a
// filesystem with encrypt, an encrypted file's bytes are ciphertext. Both
// are flags of the inode, read here from the image itself:
//
//   - every non-empty file the index lists without extents (the only way an
//     inline file appears) has its flags read, whatever the superblock says;
//     a file with extents is not inline and costs nothing;
//   - encrypt is read only on a filesystem whose superblock carries the
//     feature: the guest's kernel refuses an encrypted inode on one without.
//
// Every superblock and descriptor field is the guest's: each is bounded
// before use, nothing is allocated from one, a geometry the guard does not
// positively recognise is refused, and so is an inode it cannot read (fail
// closed): never answered from its extents.
type Ext4Guard struct {
	sup  *ext4Super
	read func(off int64, p []byte) error
}

// ext4Super is what the guard needs from a superblock.
type ext4Super struct {
	err                      error // the superblock did not read (I/O): every inode question fails with it, retryable
	features                 []string
	encrypt, inline          bool // the superblock's encrypt and inline_data feature bits
	geomErr                  error
	bs, inodeSize, ipg       int64
	descSize, gdtOff, inodes int64
	size                     int64
	// meta_bg (resize2fs and the kernel's online grow switch to it once the
	// reserved descriptor blocks run out): from descriptor block firstMeta
	// on, each block of descriptors sits at the start of the first group it
	// describes (after that group's superblock backup, if it has one).
	metaBG           bool
	firstMeta        int64
	first, perGroup  int64
	sparse, sparse2  bool
	backup0, backup1 int64
}

const (
	ext4FlagEncrypt    = 0x800
	ext4FlagInlineData = 0x10000000
	guardMaxGroups     = 1 << 22
	guardMinPerGroup   = 256
)

// ErrExt4Unrecognised is the refusal of an inode the guard cannot place: a
// superblock or descriptor it does not positively recognise. Like
// ErrUnsupportedExt4 it is final for that image; an I/O error reading the
// image is neither, and is returned as itself (retryable).
var ErrExt4Unrecognised = errors.New("ext4 layout the host does not recognise")

// NewExt4Guard reads the superblock through read (the image's bytes, size
// long). It never fails: an unreadable superblock refuses every inode it is
// asked about.
func NewExt4Guard(read func(off int64, p []byte) error, size int64) *Ext4Guard {
	sb := make([]byte, 1024)
	if size < 2048 {
		return &Ext4Guard{sup: &ext4Super{size: size, geomErr: fmt.Errorf("an image of %d bytes has no superblock", size)}, read: read}
	}
	if err := read(1024, sb); err != nil {
		return &Ext4Guard{sup: &ext4Super{err: fmt.Errorf("volimg: read the superblock: %w", err)}, read: read}
	}
	return &Ext4Guard{sup: parseExt4Super(sb, size), read: read}
}

// supCache keeps a stored image's parsed superblock by the sha of its block
// 0, which holds it: content-addressed, it never changes.
var supCache = struct {
	sync.Mutex
	m map[SHA]*ext4Super
}{m: map[SHA]*ext4Super{}}

const supCacheMax = 4096

// ImageGuard is the guard of a stored image. Its superblock is read once per
// block 0 (by sha); an inode is read only when a question needs one.
func ImageGuard(ctx context.Context, st BlockStore, org string, m *ImageMap) (*Ext4Guard, error) {
	var once sync.Once
	var l *Layered
	read := func(off int64, p []byte) error {
		once.Do(func() { l = NewLayered(ctx, st, org, m, BlockSize) })
		_, err := l.ReadAt(p, off)
		return err
	}
	sha, ok := m.BlockSHA(0)
	if !ok {
		return &Ext4Guard{sup: &ext4Super{size: m.Desc.SizeBytes, geomErr: errors.New("not ext4")}, read: read}, nil
	}
	supCache.Lock()
	sup := supCache.m[sha]
	supCache.Unlock()
	if sup == nil {
		sb := make([]byte, 1024)
		if err := read(1024, sb); err != nil {
			return nil, fmt.Errorf("volimg: read the superblock: %w", err)
		}
		sup = parseExt4Super(sb, m.Desc.SizeBytes)
		supCache.Lock()
		if len(supCache.m) >= supCacheMax {
			supCache.m = map[SHA]*ext4Super{}
		}
		supCache.m[sha] = sup
		supCache.Unlock()
	}
	return &Ext4Guard{sup: sup, read: read}, nil
}

// LayeredGuard is the guard of a scratch image as it stands now.
func LayeredGuard(l *Layered) *Ext4Guard {
	return NewExt4Guard(func(off int64, p []byte) error {
		_, err := l.ReadAt(p, off)
		return err
	}, l.Size())
}

// Features are the unsupported features the image's superblock carries.
func (g *Ext4Guard) Features() []string {
	if g == nil {
		return nil
	}
	return g.sup.features
}

func parseExt4Super(sb []byte, size int64) *ext4Super {
	s := &ext4Super{size: size}
	if binary.LittleEndian.Uint16(sb[0x38:]) != 0xEF53 {
		s.geomErr = errors.New("not ext4")
		return s
	}
	s.features = Ext4Unsupported(sb)
	for _, f := range s.features {
		s.encrypt = s.encrypt || f == "encrypt"
		s.inline = s.inline || f == "inline_data"
	}
	s.geomErr = s.geometry(sb)
	return s
}

// geometry takes what locating an inode needs, as the library does, and
// refuses what it does not positively recognise.
func (s *ext4Super) geometry(sb []byte) error {
	le16 := func(o int) int64 { return int64(binary.LittleEndian.Uint16(sb[o:])) }
	le32 := func(o int) int64 { return int64(binary.LittleEndian.Uint32(sb[o:])) }
	logBS := le32(0x18)
	if logBS > 6 {
		return fmt.Errorf("block size 2^%d", 10+logBS)
	}
	bs := int64(1024) << logBS
	first := le32(0x14)
	// Group 0 starts at the first data block, 1 for 1 KiB blocks and 0 for
	// larger ones, and its descriptors right after it.
	if bs == 1024 && first != 1 || bs > 1024 && first != 0 {
		return fmt.Errorf("first data block %d with %d-byte blocks", first, bs)
	}
	incompat := le32(0x60)
	blocks := le32(0x04)
	descSize := int64(32)
	if incompat&0x80 != 0 { // 64bit
		blocks |= le32(0x150) << 32
		descSize = le16(0xFE)
		if descSize < 64 || descSize&(descSize-1) != 0 || descSize > 1024 { // the kernel's EXT4_MIN_DESC_SIZE_64BIT
			return fmt.Errorf("descriptor size %d", descSize)
		}
	}
	perGroup, ipg := le32(0x20), le32(0x28)
	isz := int64(128) // s_rev_level 0 (EXT2_GOOD_OLD_REV): s_inode_size is not set
	switch le32(0x4C) {
	case 0:
	case 1:
		isz = le16(0x58)
	default:
		return fmt.Errorf("revision %d", le32(0x4C))
	}
	pow2 := func(v int64) bool { return v > 0 && v&(v-1) == 0 }
	if perGroup < guardMinPerGroup || perGroup > 8*bs || ipg <= 0 || ipg > 8*bs || !pow2(isz) || isz < 128 || isz > bs ||
		blocks <= first || blocks > s.size/bs+1 {
		return errors.New("superblock geometry out of bounds")
	}
	groups := (blocks - first + perGroup - 1) / perGroup
	if groups <= 0 || groups > guardMaxGroups {
		return fmt.Errorf("%d groups", groups)
	}
	if ic := le32(0x00); ic != groups*ipg {
		return fmt.Errorf("inode count %d is not %d groups of %d", ic, groups, ipg)
	}
	s.bs, s.inodeSize, s.ipg, s.descSize, s.gdtOff, s.inodes = bs, isz, ipg, descSize, (first+1)*bs, groups*ipg
	s.first, s.perGroup = first, perGroup
	s.sparse, s.sparse2 = le32(0x64)&0x1 != 0, le32(0x5C)&0x200 != 0
	s.backup0, s.backup1 = le32(0x24C), le32(0x250)
	if incompat&0x10 != 0 { // meta_bg
		s.metaBG, s.firstMeta = true, le32(0x104)
		if s.firstMeta > groups*descSize/bs+1 {
			return fmt.Errorf("first meta block group %d", s.firstMeta)
		}
	}
	return nil
}

// hasSuper reports whether group g holds a superblock backup, as the
// library decides it (ext2fs_bg_has_super).
func (s *ext4Super) hasSuper(g int64) bool {
	switch {
	case g == 0:
		return true
	case s.sparse2:
		return g == s.backup0 || g == s.backup1
	case !s.sparse || g == 1:
		return !s.sparse || g == 1
	}
	for _, b := range []int64{3, 5, 7} {
		n := b
		for n < g {
			n *= b
		}
		if n == g {
			return true
		}
	}
	return false
}

// descOff is the image offset of group g's descriptor (the library's
// ext2fs_descriptor_block_loc2).
func (s *ext4Super) descOff(g int64) int64 {
	dpb := s.bs / s.descSize
	blk := g / dpb
	if !s.metaBG || blk < s.firstMeta {
		return s.gdtOff + g*s.descSize
	}
	mg := blk * dpb // the first group this descriptor block describes
	at := s.first + mg*s.perGroup
	if s.hasSuper(mg) {
		at++
	}
	return at*s.bs + (g%dpb)*s.descSize
}

// flags reads inode ino's i_flags: one descriptor and the inode's first
// 0x24 bytes, both bounded inside the image. A layout it cannot place the
// inode in wraps ErrExt4Unrecognised; an I/O error is returned as itself.
func (g *Ext4Guard) flags(ino uint64) (uint32, error) {
	s := g.sup
	if s.err != nil {
		return 0, s.err
	}
	unrec := func(f string, a ...any) error { return fmt.Errorf("%w: %s", ErrExt4Unrecognised, fmt.Sprintf(f, a...)) }
	if s.geomErr != nil {
		return 0, unrec("%v", s.geomErr)
	}
	if ino == 0 || ino > uint64(s.inodes) {
		return 0, unrec("inode %d of %d", ino, s.inodes)
	}
	grp, idx := int64(ino-1)/s.ipg, int64(ino-1)%s.ipg
	doff := s.descOff(grp)
	if doff < 0 || doff+s.descSize > s.size {
		return 0, unrec("descriptor of group %d past the image", grp)
	}
	d := make([]byte, 64)
	if err := g.read(doff, d[:min(s.descSize, 64)]); err != nil {
		return 0, fmt.Errorf("volimg: read the descriptor of group %d: %w", grp, err)
	}
	table := int64(binary.LittleEndian.Uint32(d[0x8:]))
	if s.descSize >= 64 {
		table |= int64(binary.LittleEndian.Uint32(d[0x28:])) << 32
	}
	if table <= 0 || table > s.size/s.bs {
		return 0, unrec("inode table of group %d at block %d", grp, table)
	}
	off := table*s.bs + idx*s.inodeSize
	if off < table*s.bs || off+0x24 > s.size {
		return 0, unrec("inode %d past the image", ino)
	}
	in := make([]byte, 0x24)
	if err := g.read(off, in); err != nil {
		return 0, fmt.Errorf("volimg: read inode %d: %w", ino, err)
	}
	return binary.LittleEndian.Uint32(in[0x20:]), nil
}

// inodeFlags is flags, naming e in the error.
func (g *Ext4Guard) inodeFlags(e *Entry) (uint32, error) {
	fl, err := g.flags(e.Ino)
	if err != nil {
		return 0, fmt.Errorf("%s (inode %d): %w", e.Path, e.Ino, err)
	}
	return fl, nil
}

// Refused reports whether err is one of the guard's final refusals (a file
// kept inside its inode or encrypted, or a layout it does not recognise),
// as against an I/O error, which is retryable.
func Refused(err error) bool {
	return errors.Is(err, ErrUnsupportedExt4) || errors.Is(err, ErrExt4Unrecognised)
}

// Content is the refusal to answer for file e's bytes by its extents, or nil:
// a file kept inside its inode, or encrypted (Refused); or the I/O error that
// kept the guard from knowing (retryable). An empty file has no bytes to get
// wrong.
func (g *Ext4Guard) Content(e *Entry) error {
	if g == nil || e == nil || e.Type != TypeFile || e.Size == 0 {
		return nil
	}
	if len(e.Extents) > 0 {
		return g.encrypted(e) // not inline: only ciphertext is left to refuse
	}
	fl, err := g.inodeFlags(e)
	if errors.Is(err, ErrExt4Unrecognised) && !g.sup.inline && !g.sup.encrypt {
		// An honest filesystem never has an inline file without the
		// inline_data bit: on a layout the guard cannot place, the file is
		// what its entry says (holes), as on main. Only a guest that set the
		// flag by hand, on its own file, gets zeros.
		return nil
	}
	if err != nil {
		return err
	}
	switch {
	case fl&ext4FlagInlineData != 0:
		return fmt.Errorf("%w: inline_data: %s keeps its bytes inside its inode, which the host's index does not read", ErrUnsupportedExt4, e.Path)
	case g.sup.encrypt && fl&ext4FlagEncrypt != 0:
		return encryptedErr(e)
	}
	return nil
}

func encryptedErr(e *Entry) error {
	return fmt.Errorf("%w: encrypt (turned on inside the guest): %s is encrypted, and the host would present its bytes and names as ciphertext", ErrUnsupportedExt4, e.Path)
}

// encrypted is the refusal of e when its inode is encrypted (its bytes are
// ciphertext). Only on a filesystem with encrypt.
func (g *Ext4Guard) encrypted(e *Entry) error {
	if g == nil || e == nil || !g.sup.encrypt {
		return nil
	}
	fl, err := g.inodeFlags(e)
	if err != nil {
		return err
	}
	if fl&ext4FlagEncrypt != 0 {
		return encryptedErr(e)
	}
	return nil
}
