package volimg

import (
	"context"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The ext4 feature words pt-volfs mkfs pins (PT_VOLFS_FEATURES).
const (
	pinnedCompat   = 0x3C  // has_journal ext_attr resize_inode dir_index
	pinnedIncompat = 0x2C2 // filetype extent 64bit flex_bg
	pinnedROCompat = 0x46B // sparse_super large_file huge_file dir_nlink extra_isize metadata_csum
)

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
}
