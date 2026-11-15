package volimg

import (
	"encoding/binary"
	"errors"
	"fmt"
)

// ErrUnsupportedExt4 is the error a read-write open of an image whose ext4
// carries a feature the host cannot write fails with (errors.Is).
var ErrUnsupportedExt4 = errors.New("ext4 feature the host cannot write")

// unsupportedExt4 are the ext4 features the host's own readers and writers
// (pt-volfs and the library it is built on, the index, the block map) do not
// handle the way the guest's kernel does: fast_commit keeps the latest
// metadata changes in a log past the jbd2 transactions the journal replay
// applies, inline_data keeps file bytes in the inode, encrypt stores names and
// contents as ciphertext, and casefold matches names without case. pt-volfs
// mkfs clears them all whatever the host's mke2fs.conf says, and the kernel
// never sets one on a mounted filesystem (only mke2fs or tune2fs does), so a
// volume carries one only if its guest reformatted or retuned it.
//
// Such a volume is still saved block for block, and read as before: the
// library reads each of the four on-disk formats as stored (inline data, the
// names as written, the ciphertext), and the replay applies the full
// transactions, as it always did. What is refused is a write through the
// files path (the gateway's read-write open, ReadWriteRefused): the library
// would put plaintext names and bytes into an encrypted directory, a name a
// case-folded directory already holds under another case, or file bytes
// beside an inline file, and the guest would then read garbage or fsck
// errors. The volume's health names what the guest turned on and what it
// costs. Not here: orphan_file and metadata_csum_seed, which newer
// mke2fs.conf defaults set and every reader handles, and bigalloc and
// sparse_super2, which the largest volumes are made with (a cluster of
// blocks a bitmap bit, two backup superblocks): where the block map cannot
// read a layout it says so and the delta skips it (DataUnmapped), it never
// misreads one.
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

// ReadWriteRefused are the features a read-write open refuses, with what a
// write through the host's library would do to such a filesystem.
var ReadWriteRefused = map[string]string{
	"inline_data": "it would write file bytes beside the ones ext4 keeps inside the inode",
	"encrypt":     "it would write plaintext names and contents into encrypted directories",
	"casefold":    "it would add names a case-folded directory already holds under another case",
}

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

// volfsRefusal is why StartVolfs refuses an image whose superblock is sb, or
// nil: only a read-write open, and only for ReadWriteRefused.
func volfsRefusal(sb []byte, rw bool) error {
	if !rw {
		return nil
	}
	for _, f := range Ext4Unsupported(sb) {
		if why, ok := ReadWriteRefused[f]; ok {
			return fmt.Errorf("%w: %s (turned on inside the guest): writes through the files API are refused, since %s", ErrUnsupportedExt4, f, why)
		}
	}
	return nil
}
