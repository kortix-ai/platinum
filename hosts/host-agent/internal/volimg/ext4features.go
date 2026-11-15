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
// journal replay and index walk, the block map) do not read: fast_commit's
// log lives past the jbd2 transactions the replay applies, inline_data keeps
// file bytes in the inode, and encrypt and casefold change what a name and
// its bytes mean. pt-volfs mkfs clears them all whatever the host's
// mke2fs.conf says, and the kernel never sets one on a mounted filesystem
// (only mke2fs or tune2fs does), so a volume carries one only if its guest
// reformatted or retuned it. Such a volume is still saved block for block;
// only the journal replay refuses one (fast_commit, ReplayRefused), and the
// volume's health says what the others cost (Ext4Unsupported). Not here:
// orphan_file and metadata_csum_seed, which newer mke2fs.conf defaults set
// and every reader handles, and bigalloc and sparse_super2, which the largest
// volumes are made with (a cluster of blocks a bitmap bit, two backup
// superblocks): where the block map cannot read a layout it says so and the
// delta skips it (DataUnmapped), it never misreads one.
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

// ReplayRefused is the feature the journal replay refuses: it applies jbd2
// transactions only, so the fast-commit blocks after them would be dropped
// from the replayed image without a word.
const ReplayRefused = "fast_commit"

// Ext4Unsupported names the features of unsupportedExt4 a superblock (the
// 1024 bytes at offset 1024) carries, in that order. Anything that is not an
// ext4 superblock carries none: whoever parses it says what is wrong with it.
func Ext4Unsupported(sb []byte) []string {
	if len(sb) < 0x68 || binary.LittleEndian.Uint16(sb[0x38:]) != 0xEF53 {
		return nil
	}
	var on []string
	for _, f := range unsupportedExt4 {
		if binary.LittleEndian.Uint32(sb[f.word:])&f.bit != 0 {
			on = append(on, f.name)
		}
	}
	return on
}

// CheckExt4Features refuses a superblock that carries a feature in
// unsupportedExt4.
func CheckExt4Features(sb []byte) error {
	if on := Ext4Unsupported(sb); len(on) > 0 {
		return fmt.Errorf("%w: %s", ErrUnsupportedExt4, strings.Join(on, ","))
	}
	return nil
}

// volfsRefusal is why StartVolfs refuses an image whose superblock is sb, or
// nil. Only the replay refuses a feature: everything else reads the image as
// it always did, and the volume's health names what it misses.
func volfsRefusal(sb []byte, replay bool) error {
	if !replay {
		return nil
	}
	for _, f := range Ext4Unsupported(sb) {
		if f == ReplayRefused {
			return fmt.Errorf("%w: %s (the journal replay would drop its fast-commit blocks; turn it off in the guest: tune2fs -O ^fast_commit on the unmounted filesystem)", ErrUnsupportedExt4, f)
		}
	}
	return nil
}
