package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
)

// Ext4Guard says, per inode, whether the host may answer for a file from its
// index entry: its extents, and its name. On a filesystem whose guest turned
// on inline_data, a small file or directory can keep its bytes inside its
// inode (the index lists it with no extents, so a read by extents gives
// zeros); with encrypt, an encrypted file's bytes and an encrypted
// directory's names are ciphertext. Both are flags of the inode
// (EXT4_INLINE_DATA_FL, EXT4_ENCRYPT_FL), read here from the image itself;
// a filesystem without either feature is never read past its superblock.
//
// Every bytes and offsets field is the guest's: each is bounded before use,
// nothing is allocated from one, and an inode that cannot be read is refused
// (fail closed), never answered from its extents.
type Ext4Guard struct {
	read     func(off int64, p []byte) error
	size     int64
	features []string
	err      error // the superblock did not read: everything is refused
	inline   bool
	encrypt  bool
	// The geometry the inode lookup needs, from the superblock.
	bs, inodeSize, inodesPerGroup, descSize, gdtOff, groups int64
	geomErr                                                 error
}

const (
	ext4FlagEncrypt    = 0x800
	ext4FlagInlineData = 0x10000000
	// Bounds of the guest's geometry (ext4_fill_super's own, and mke2fs's).
	guardMaxGroups   = 1 << 22
	guardMinPerGroup = 256
)

// ErrExt4Unreadable is the refusal of an inode the guard could not read.
var ErrExt4Unreadable = errors.New("ext4 inode the host cannot read")

// NewExt4Guard reads the superblock through read (the image's bytes, size
// long). It never fails: an unreadable superblock refuses every file.
func NewExt4Guard(read func(off int64, p []byte) error, size int64) *Ext4Guard {
	g := &Ext4Guard{read: read, size: size}
	sb := make([]byte, 1024)
	if size < 2048 {
		g.err = fmt.Errorf("%w: an image of %d bytes has no superblock", ErrExt4Unreadable, size)
		return g
	}
	if err := read(1024, sb); err != nil {
		g.err = fmt.Errorf("%w: superblock: %v", ErrExt4Unreadable, err)
		return g
	}
	g.features = Ext4Unsupported(sb)
	for _, f := range g.features {
		g.inline = g.inline || f == "inline_data"
		g.encrypt = g.encrypt || f == "encrypt"
	}
	if g.inline || g.encrypt {
		g.geomErr = g.geometry(sb)
	}
	return g
}

// ImageGuard is NewExt4Guard over a stored image.
func ImageGuard(ctx context.Context, st BlockStore, org string, m *ImageMap) *Ext4Guard {
	l := NewLayered(ctx, st, org, m, BlockSize)
	return NewExt4Guard(func(off int64, p []byte) error {
		_, err := l.ReadAt(p, off)
		return err
	}, m.Desc.SizeBytes)
}

// Features are the unsupported features the image carries (Ext4Unsupported).
func (g *Ext4Guard) Features() []string {
	if g == nil {
		return nil
	}
	return g.features
}

// ImageGuardIfNeeded is ImageGuard for an image that carries inline_data or
// encrypt, and nil (which refuses nothing) for every other: the features of
// an image are read once per block 0 (ImageExt4Unsupported), and nothing
// past the superblock is read for an image without either.
func ImageGuardIfNeeded(ctx context.Context, st BlockStore, org string, m *ImageMap) (*Ext4Guard, error) {
	on, err := ImageExt4Unsupported(ctx, st, org, m)
	if err != nil {
		return nil, err
	}
	for _, f := range on {
		if f == "inline_data" || f == "encrypt" {
			return ImageGuard(ctx, st, org, m), nil
		}
	}
	return nil, nil
}

func (g *Ext4Guard) geometry(sb []byte) error {
	le16 := func(o int) int64 { return int64(binary.LittleEndian.Uint16(sb[o:])) }
	le32 := func(o int) int64 { return int64(binary.LittleEndian.Uint32(sb[o:])) }
	logBS := le32(0x18)
	if logBS > 6 {
		return fmt.Errorf("block size 2^%d", 10+logBS)
	}
	bs := int64(1024) << logBS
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
	first, perGroup, ipg, isz := le32(0x14), le32(0x20), le32(0x28), le16(0x58)
	pow2 := func(v int64) bool { return v > 0 && v&(v-1) == 0 }
	if perGroup < guardMinPerGroup || perGroup > 8*bs || ipg <= 0 || ipg > 8*bs || !pow2(isz) || isz < 128 || isz > bs ||
		blocks <= first || first > 1 || blocks > g.size/bs+1 {
		return errors.New("superblock geometry out of bounds")
	}
	groups := (blocks - first + perGroup - 1) / perGroup
	if groups <= 0 || groups > guardMaxGroups {
		return fmt.Errorf("%d groups", groups)
	}
	if ic := le32(0x00); ic != groups*ipg {
		return fmt.Errorf("inode count %d is not %d groups of %d", ic, groups, ipg)
	}
	g.bs, g.inodeSize, g.inodesPerGroup, g.descSize, g.gdtOff, g.groups = bs, isz, ipg, descSize, (first+1)*bs, groups
	return nil
}

// flags reads inode ino's i_flags: one descriptor and the inode's first
// 0x24 bytes, both bounded inside the image.
func (g *Ext4Guard) flags(ino uint64) (uint32, error) {
	if g.geomErr != nil {
		return 0, g.geomErr
	}
	if ino == 0 || ino > uint64(g.groups*g.inodesPerGroup) {
		return 0, fmt.Errorf("inode %d of %d", ino, g.groups*g.inodesPerGroup)
	}
	grp, idx := int64(ino-1)/g.inodesPerGroup, int64(ino-1)%g.inodesPerGroup
	doff := g.gdtOff + grp*g.descSize
	if doff < 0 || doff+g.descSize > g.size {
		return 0, fmt.Errorf("descriptor of group %d past the image", grp)
	}
	d := make([]byte, 64)
	if err := g.read(doff, d[:min(g.descSize, 64)]); err != nil {
		return 0, err
	}
	table := int64(binary.LittleEndian.Uint32(d[0x8:]))
	if g.descSize >= 64 {
		table |= int64(binary.LittleEndian.Uint32(d[0x28:])) << 32
	}
	if table <= 0 || table > g.size/g.bs {
		return 0, fmt.Errorf("inode table of group %d at block %d", grp, table)
	}
	off := table*g.bs + idx*g.inodeSize
	if off < 0 || off+0x24 > g.size || off < table*g.bs {
		return 0, fmt.Errorf("inode %d past the image", ino)
	}
	in := make([]byte, 0x24)
	if err := g.read(off, in); err != nil {
		return 0, err
	}
	return binary.LittleEndian.Uint32(in[0x20:]), nil
}

// check is the refusal of e's inode, or nil: nothing to check on a
// filesystem without inline_data or encrypt. names: only ciphertext is
// refused (the index lists an inline directory's entries in full: pt-volfs
// walks it through the library).
func (g *Ext4Guard) check(e *Entry, what string, names bool) error {
	if g == nil {
		return nil // an image that carries neither feature
	}
	if g.err != nil {
		return g.err
	}
	if !g.inline && !g.encrypt {
		return nil
	}
	fl, err := g.flags(e.Ino)
	if err != nil {
		return fmt.Errorf("%w: %s (inode %d): %v", ErrExt4Unreadable, e.Path, e.Ino, err)
	}
	switch {
	case g.encrypt && fl&ext4FlagEncrypt != 0:
		return fmt.Errorf("%w: encrypt (turned on inside the guest): %s is encrypted, and the host would answer its %s as ciphertext", ErrUnsupportedExt4, e.Path, what)
	case !names && g.inline && fl&ext4FlagInlineData != 0:
		return fmt.Errorf("%w: inline_data (turned on inside the guest): %s keeps its %s inside its inode, which the host's index does not read", ErrUnsupportedExt4, e.Path, what)
	}
	return nil
}

// Content is the refusal to answer for file e's bytes from its extents, or
// nil.
func (g *Ext4Guard) Content(e *Entry) error {
	if e == nil || e.Type != TypeFile {
		return nil
	}
	return g.check(e, "bytes", false)
}

// Names is the refusal to present directory e's children by the names its
// index gives (an encrypted directory's are ciphertext), or nil.
func (g *Ext4Guard) Names(e *Entry) error {
	if e == nil || e.Type != TypeDir {
		return nil
	}
	return g.check(e, "names", true)
}

// Encrypted is the refusal to present e at all where its name could be its
// parent's ciphertext (a listing past it, a diff), or nil: any encrypted
// inode, file or directory.
func (g *Ext4Guard) Encrypted(e *Entry) error {
	if e == nil {
		return nil
	}
	return g.check(e, "name", true)
}
