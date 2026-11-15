package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"sync"
)

// ErrUnsupportedExt4 is the error an image whose ext4 carries a feature the
// host cannot write, or read right, fails with (errors.Is).
var ErrUnsupportedExt4 = errors.New("ext4 feature the host does not handle")

// unsupportedExt4 are the ext4 features the host's own readers and writers
// (pt-volfs and the library it is built on, the index, the gateway's reads
// and merges) do not handle the way the guest's kernel does: fast_commit
// keeps the latest metadata changes in a log past the jbd2 transactions,
// inline_data keeps a small file's bytes in its inode (the index lists such
// a file with no extents, so a read by extents gives zeros), encrypt stores
// names and contents as ciphertext, and casefold matches names without case.
// pt-volfs mkfs makes every volume without them, and the kernel never sets
// one on a mounted filesystem (only mke2fs or tune2fs does), so a volume
// carries one only if its guest reformatted or retuned it. Its blocks are
// saved as for any other volume; what the files path cannot do with it is
// refused by name (FilesRefusal), and the volume's health says so.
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

// filesCost is what the files path would do to a filesystem carrying each
// feature it refuses.
var filesCost = map[string]string{
	"inline_data": "the host reads a small file kept inside its inode as zeros and writes file bytes beside it",
	"encrypt":     "the host reads ciphertext and writes plaintext names and contents into encrypted directories",
	"casefold":    "the host compares names with case, so a merge reads a renamed case as a delete and a write can add a name the directory already holds",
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

// FilesRefusal is the error the files path (a read, a write, an upload, a
// merge) answers for an image carrying features (Ext4Unsupported), or nil
// when none of them is one it cannot handle (fast_commit is not: the files
// path reads and writes a filesystem with it as any other).
func FilesRefusal(features []string) error {
	for _, f := range features {
		if why, ok := filesCost[f]; ok {
			return fmt.Errorf("%w: %s (turned on inside the guest): reads, writes and merges of its files through the host are refused, since %s", ErrUnsupportedExt4, f, why)
		}
	}
	return nil
}

// ext4Seen caches the features of an image's block 0 by its sha: the block is
// content-addressed, so what it carries never changes.
var ext4Seen = struct {
	sync.Mutex
	m map[SHA][]string
}{m: map[SHA][]string{}}

const ext4SeenMax = 4096

// ImageExt4Unsupported is Ext4Unsupported of an image's superblock, read
// from its block 0 (cached by that block's sha).
func ImageExt4Unsupported(ctx context.Context, st BlockStore, org string, m *ImageMap) ([]string, error) {
	sha, ok := m.BlockSHA(0)
	if !ok {
		return nil, nil // a hole: not ext4
	}
	ext4Seen.Lock()
	on, hit := ext4Seen.m[sha]
	ext4Seen.Unlock()
	if hit {
		return on, nil
	}
	sb := make([]byte, 1024)
	if _, err := NewLayered(ctx, st, org, m, BlockSize).ReadAt(sb, 1024); err != nil {
		return nil, fmt.Errorf("volimg: read the superblock: %w", err)
	}
	on = Ext4Unsupported(sb)
	ext4Seen.Lock()
	if len(ext4Seen.m) >= ext4SeenMax {
		ext4Seen.m = map[SHA][]string{}
	}
	ext4Seen.m[sha] = on
	ext4Seen.Unlock()
	return on, nil
}
