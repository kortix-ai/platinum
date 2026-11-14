package volimg

import (
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
)

// ErrUnsupportedExt4 is the error an image whose ext4 carries a feature the
// host-side readers do not handle fails with (errors.Is).
var ErrUnsupportedExt4 = errors.New("ext4 feature the host does not read")

// unsupportedExt4 are the ext4 features the host's own readers (pt-volfs's
// journal replay and index walk, the block map, vold's metadata map) would
// misread rather than refuse: fast_commit's log lives past the jbd2
// transactions the replay applies, inline_data keeps file bytes in the
// inode, and encrypt and casefold change what a name and its bytes mean.
// pt-volfs mkfs clears them all whatever the host's mke2fs.conf says, and
// the kernel never sets one on a mounted filesystem (only mke2fs or tune2fs
// does), so a volume carries one only if its guest reformatted or retuned
// it. Not here: orphan_file and metadata_csum_seed, which newer mke2fs.conf
// defaults set and every reader handles, and bigalloc and sparse_super2,
// which the largest volumes are made with (a cluster of blocks a bitmap bit,
// two backup superblocks): where the block map cannot read a layout it says
// so and the delta skips it (DataUnmapped), it never misreads one.
var unsupportedExt4 = []struct {
	word int // superblock offset of the feature word
	bit  uint32
	name string
}{
	{0x5C, 0x400, "fast_commit"},  // s_feature_compat
	{0x60, 0x8000, "inline_data"}, // s_feature_incompat
	{0x60, 0x10000, "encrypt"},
	{0x60, 0x20000, "casefold"},
}

// CheckExt4Features refuses a superblock (the 1024 bytes at offset 1024)
// that carries a feature in unsupportedExt4. Anything that is not an ext4
// superblock passes: whoever parses it says what is wrong with it.
func CheckExt4Features(sb []byte) error {
	if len(sb) < 0x68 || binary.LittleEndian.Uint16(sb[0x38:]) != 0xEF53 {
		return nil
	}
	var bad []string
	for _, f := range unsupportedExt4 {
		if binary.LittleEndian.Uint32(sb[f.word:])&f.bit != 0 {
			bad = append(bad, f.name)
		}
	}
	if len(bad) == 0 {
		return nil
	}
	return fmt.Errorf("%w: %s", ErrUnsupportedExt4, strings.Join(bad, ","))
}
