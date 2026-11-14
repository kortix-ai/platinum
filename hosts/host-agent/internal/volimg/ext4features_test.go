package volimg

import (
	"context"
	"encoding/binary"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The ext4 feature words pt-volfs mkfs pins (PT_VOLFS_FEATURES).
const (
	pinnedCompat   = 0x3C  // has_journal ext_attr resize_inode dir_index
	pinnedIncompat = 0x2C2 // filetype extent 64bit flex_bg
	pinnedROCompat = 0x46B // sparse_super large_file huge_file dir_nlink extra_isize metadata_csum
)

// bytesIO serves an image held in memory.
type bytesIO []byte

func (b bytesIO) ReadAt(p []byte, off int64) (int, error)  { return copy(p, b[off:]), nil }
func (b bytesIO) WriteAt(p []byte, off int64) (int, error) { return copy(b[off:], p), nil }

func craftedExt4(compat, incompat, ro uint32) []byte {
	img := make([]byte, 4096)
	sb := img[1024:]
	binary.LittleEndian.PutUint16(sb[0x38:], 0xEF53)
	binary.LittleEndian.PutUint32(sb[0x5C:], compat)
	binary.LittleEndian.PutUint32(sb[0x60:], incompat)
	binary.LittleEndian.PutUint32(sb[0x64:], ro)
	return img
}

// An image with a feature the host would misread is refused before any
// helper runs; what images already carry (the pinned set, plus the
// orphan_file and metadata_csum_seed newer mke2fs.conf defaults add) and
// bigalloc, which the delta reads as an unmapped layout, are not.
func TestStartVolfsRefusesUnsupportedExt4Features(t *testing.T) {
	const orphanFile, orphanPresent, csumSeed = 0x1000, 0x10000, 0x2000
	ok := map[string][]byte{
		"pinned":                    craftedExt4(pinnedCompat, pinnedIncompat, pinnedROCompat),
		"orphan_file, csum_seed":    craftedExt4(pinnedCompat|orphanFile, pinnedIncompat|csumSeed, pinnedROCompat|orphanPresent),
		"needs recovery":            craftedExt4(pinnedCompat, pinnedIncompat|0x4, pinnedROCompat),
		"bigalloc":                  craftedExt4(pinnedCompat, pinnedIncompat, pinnedROCompat|0x200),
		"bigalloc, sparse_super2":   craftedExt4(pinnedCompat|0x200, pinnedIncompat, pinnedROCompat|0x200),
		"not ext4 (left to the fs)": make([]byte, 4096),
	}
	for name, img := range ok {
		if err := CheckExt4Features(img[1024:2048]); err != nil {
			t.Errorf("%s: %v", name, err)
		}
	}
	for want, img := range map[string][]byte{
		"fast_commit": craftedExt4(pinnedCompat|0x400, pinnedIncompat, pinnedROCompat),
		"inline_data": craftedExt4(pinnedCompat, pinnedIncompat|0x8000, pinnedROCompat),
		"encrypt":     craftedExt4(pinnedCompat, pinnedIncompat|0x10000, pinnedROCompat),
		"casefold":    craftedExt4(pinnedCompat, pinnedIncompat|0x20000, pinnedROCompat),
	} {
		// No helper exists at this path: only the refusal can answer.
		_, err := StartVolfs(context.Background(), VolfsOptions{Helper: "/nonexistent/pt-volfs", ReplayJournal: true}, bytesIO(img))
		if !errors.Is(err, ErrUnsupportedExt4) || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want ErrUnsupportedExt4 naming it", want, err)
		}
	}
}

// pt-volfs mkfs makes exactly the pinned features, default mount options
// and inode size whatever mke2fs.conf asks for. Needs a built pt-volfs and
// mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestVolfsMkfsPinsExt4Features(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	dir := t.TempDir()
	conf := filepath.Join(dir, "mke2fs.conf")
	hostile := `[defaults]
	base_features = sparse_super,large_file,filetype,resize_inode,dir_index,ext_attr
	default_mntopts = acl,user_xattr,journal_data

[fs_types]
	ext4 = {
		features = has_journal,extent,huge_file,flex_bg,metadata_csum,64bit,dir_nlink,extra_isize,fast_commit,inline_data,orphan_file,metadata_csum_seed
	}
`
	if err := os.WriteFile(conf, []byte(hostile), 0o644); err != nil {
		t.Fatal(err)
	}
	img := filepath.Join(dir, "img")
	cmd := exec.Command(helper, "mkfs", "--size", "67108864", "--out", img)
	cmd.Env = append(os.Environ(), "MKE2FS_CONFIG="+conf)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v %s", err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	sb := make([]byte, 1024)
	if _, err := f.ReadAt(sb, 1024); err != nil {
		t.Fatal(err)
	}
	le := binary.LittleEndian
	if c, i, r := le.Uint32(sb[0x5C:]), le.Uint32(sb[0x60:]), le.Uint32(sb[0x64:]); c != pinnedCompat || i != pinnedIncompat || r != pinnedROCompat {
		t.Errorf("features compat %#x incompat %#x ro_compat %#x, want %#x %#x %#x", c, i, r, pinnedCompat, pinnedIncompat, pinnedROCompat)
	}
	if is := le.Uint16(sb[0x58:]); is != 256 {
		t.Errorf("inode size %d, want 256", is)
	}
	// s_default_mount_opts: user_xattr|acl, data=ordered (no JMODE bits).
	if mo := le.Uint32(sb[0x100:]); mo != 0x0C {
		t.Errorf("default mount options %#x, want 0xc", mo)
	}
	ctx := context.Background()
	fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper}, fileIO{f})
	if err != nil {
		t.Fatalf("the pinned image: %v", err)
	}
	fs.Kill()
	// The same image once something turned fast_commit on.
	le.PutUint32(sb[0x5C:], pinnedCompat|0x400)
	if _, err := f.WriteAt(sb, 1024); err != nil {
		t.Fatal(err)
	}
	if _, err := StartVolfs(ctx, VolfsOptions{Helper: helper, ReplayJournal: true}, fileIO{f}); !errors.Is(err, ErrUnsupportedExt4) {
		t.Fatalf("fast_commit image: %v, want ErrUnsupportedExt4", err)
	}
}
