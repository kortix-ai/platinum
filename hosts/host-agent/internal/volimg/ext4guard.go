package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
)

// Ext4Guard says, per inode, whether the host may answer for or publish an
// index entry. The index is pt-volfs's walk through the library, which lists
// a file kept inside its inode (EXT4_INLINE_DATA_FL) with its size and no
// extents, so a read by extents gives zeros; on a filesystem with encrypt, an
// encrypted inode's bytes and names are ciphertext; in a case-folded
// directory (EXT4_CASEFOLD_FL) two names that differ only in case are one,
// so a sync's put and delete of a case-only rename removes the file. Those
// are flags of the inode, read here from the image itself:
//
//   - every non-empty file the index lists without extents (the only way an
//     inline file appears) has its flags read, whatever the superblock says;
//     a file with extents is not inline and costs nothing;
//   - encrypt and casefold are read only on a filesystem whose superblock
//     carries the feature: the guest's kernel refuses an inode with either
//     flag on a filesystem without it, so without the feature its names are
//     the bytes the guest wrote and reads back.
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
	err                      error // the superblock did not read: every inode question is refused
	features                 []string
	encrypt, casefold        bool
	geomErr                  error
	bs, inodeSize, ipg       int64
	descSize, gdtOff, inodes int64
	size                     int64
}

const (
	ext4FlagEncrypt    = 0x800
	ext4FlagInlineData = 0x10000000
	ext4FlagCasefold   = 0x40000000
	guardMaxGroups     = 1 << 22
	guardMinPerGroup   = 256
)

// ErrExt4Unreadable is the refusal of an inode the guard could not read.
var ErrExt4Unreadable = errors.New("ext4 inode the host cannot read")

// NewExt4Guard reads the superblock through read (the image's bytes, size
// long). It never fails: an unreadable superblock refuses every inode it is
// asked about.
func NewExt4Guard(read func(off int64, p []byte) error, size int64) *Ext4Guard {
	sb := make([]byte, 1024)
	if size < 2048 {
		return &Ext4Guard{sup: &ext4Super{err: fmt.Errorf("%w: an image of %d bytes has no superblock", ErrExt4Unreadable, size)}, read: read}
	}
	if err := read(1024, sb); err != nil {
		return &Ext4Guard{sup: &ext4Super{err: fmt.Errorf("%w: superblock: %v", ErrExt4Unreadable, err)}, read: read}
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

// ImageExt4Unsupported is Ext4Unsupported of a stored image's superblock.
func ImageExt4Unsupported(ctx context.Context, st BlockStore, org string, m *ImageMap) ([]string, error) {
	g, err := ImageGuard(ctx, st, org, m)
	if err != nil {
		return nil, err
	}
	return g.Features(), nil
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
		s.casefold = s.casefold || f == "casefold"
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
	if incompat&0x10 != 0 { // meta_bg: descriptors spread over the disk
		return errors.New("meta_bg")
	}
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
	return nil
}

// flags reads inode ino's i_flags: one descriptor and the inode's first
// 0x24 bytes, both bounded inside the image.
func (g *Ext4Guard) flags(ino uint64) (uint32, error) {
	s := g.sup
	if s.err != nil {
		return 0, s.err
	}
	if s.geomErr != nil {
		return 0, s.geomErr
	}
	if ino == 0 || ino > uint64(s.inodes) {
		return 0, fmt.Errorf("inode %d of %d", ino, s.inodes)
	}
	grp, idx := int64(ino-1)/s.ipg, int64(ino-1)%s.ipg
	doff := s.gdtOff + grp*s.descSize
	if doff < 0 || doff+s.descSize > s.size {
		return 0, fmt.Errorf("descriptor of group %d past the image", grp)
	}
	d := make([]byte, 64)
	if err := g.read(doff, d[:min(s.descSize, 64)]); err != nil {
		return 0, err
	}
	table := int64(binary.LittleEndian.Uint32(d[0x8:]))
	if s.descSize >= 64 {
		table |= int64(binary.LittleEndian.Uint32(d[0x28:])) << 32
	}
	if table <= 0 || table > s.size/s.bs {
		return 0, fmt.Errorf("inode table of group %d at block %d", grp, table)
	}
	off := table*s.bs + idx*s.inodeSize
	if off < table*s.bs || off+0x24 > s.size {
		return 0, fmt.Errorf("inode %d past the image", ino)
	}
	in := make([]byte, 0x24)
	if err := g.read(off, in); err != nil {
		return 0, err
	}
	return binary.LittleEndian.Uint32(in[0x20:]), nil
}

// inodeFlags is flags, as a refusal of e when they cannot be read.
func (g *Ext4Guard) inodeFlags(e *Entry) (uint32, error) {
	fl, err := g.flags(e.Ino)
	if err != nil {
		return 0, fmt.Errorf("%w: %s (inode %d): %v", ErrExt4Unreadable, e.Path, e.Ino, err)
	}
	return fl, nil
}

// Content is the refusal to answer for file e's bytes by its extents, or nil:
// a file kept inside its inode, or encrypted.
func (g *Ext4Guard) Content(e *Entry) error {
	if g == nil || e == nil || e.Type != TypeFile {
		return nil
	}
	if e.Size == 0 || len(e.Extents) > 0 {
		return g.Encrypted(e) // not inline: only ciphertext is left to refuse
	}
	fl, err := g.inodeFlags(e)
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

// Encrypted is the refusal to present or publish e (any type) when its inode
// is encrypted: its bytes, its children's names and (inside an encrypted
// directory) its own are ciphertext. Only on a filesystem with encrypt.
func (g *Ext4Guard) Encrypted(e *Entry) error {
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

// Names is the refusal to present directory e's children by the names its
// index gives, or nil: an encrypted directory's are ciphertext.
func (g *Ext4Guard) Names(e *Entry) error {
	if e == nil || e.Type != TypeDir {
		return nil
	}
	return g.Encrypted(e)
}

// Casefolded is the refusal to publish a change of an entry inside directory
// dir when dir folds case: a case-only rename arrives as a put and a delete
// of one name. Only on a filesystem with casefold.
func (g *Ext4Guard) Casefolded(dir *Entry) error {
	if g == nil || dir == nil || dir.Type != TypeDir || !g.sup.casefold {
		return nil
	}
	fl, err := g.inodeFlags(dir)
	if err != nil {
		return err
	}
	if fl&ext4FlagCasefold != 0 {
		return fmt.Errorf("%w: casefold (turned on inside the guest): %s matches names without case, so the host does not publish changes inside it", ErrUnsupportedExt4, dir.Path)
	}
	return nil
}

// Folders reports whether a change's directories need asking (Publishable
// with its parent): only on a filesystem with encrypt or casefold.
func (g *Ext4Guard) Folders() bool { return g != nil && (g.sup.encrypt || g.sup.casefold) }

// Publishable is the refusal to publish a change of e (the version the
// change names; nil when it has none) inside directory parent, or nil:
// nothing encrypted, nothing inside an encrypted or case-folded directory,
// and no file whose bytes the host cannot read.
func (g *Ext4Guard) Publishable(e, parent *Entry) error {
	if err := g.Encrypted(e); err != nil {
		return err
	}
	if err := g.Encrypted(parent); err != nil {
		return err
	}
	if err := g.Content(e); err != nil {
		return err
	}
	return g.Casefolded(parent)
}
