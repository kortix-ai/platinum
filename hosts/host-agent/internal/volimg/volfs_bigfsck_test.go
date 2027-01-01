package volimg

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

// The fsck a merge or a sub_path build runs on its result passes on a fresh
// empty image of a large size class, under the helper's real limits (its
// seccomp filter and the 2 GiB address-space cap StartVolfs sets). The
// descriptor check once took a bit per block of the image (2 GiB at
// 64 TiB) and failed every such fsck with ENOMEM.
//
// The image must be a sparse file past ext4's 16 TiB file size limit, so it
// goes on tmpfs: PT_VOLFS_BIG_DIR, else /dev/shm (mkfs writes ~70 MB).
// Needs a built pt-volfs and mke2fs: PT_VOLFS_TEST_HELPER=<path>.
func TestVolfsFsckOfALargeEmptyImage(t *testing.T) {
	helper := os.Getenv("PT_VOLFS_TEST_HELPER")
	if helper == "" {
		t.Skip("PT_VOLFS_TEST_HELPER is not set")
	}
	if _, err := exec.LookPath("mke2fs"); err != nil {
		t.Skip("mke2fs is not installed")
	}
	base := os.Getenv("PT_VOLFS_BIG_DIR")
	if base == "" {
		base = "/dev/shm"
	}
	dir, err := os.MkdirTemp(base, "volfs-bigfsck-")
	if err != nil {
		t.Skipf("no tmpfs for a sparse 64 TiB image: %v", err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	img := filepath.Join(dir, "img")
	if out, err := exec.Command(helper, "mkfs", "--size", "70368744177664", "--out", img).CombinedOutput(); err != nil {
		t.Skipf("mkfs of a 64 TiB image in %s: %v %s", base, err, out)
	}
	f, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	ctx := context.Background()
	for _, rw := range []bool{false, true} {
		fs, err := StartVolfs(ctx, VolfsOptions{Helper: helper, RW: rw}, fileIO{f})
		if err != nil {
			t.Fatalf("open (rw=%v): %v", rw, err)
		}
		if err := fs.Fsck(); err != nil {
			fs.Kill()
			t.Fatalf("fsck (rw=%v): %v", rw, err)
		}
		if err := fs.Close(); err != nil {
			t.Fatalf("close (rw=%v): %v", rw, err)
		}
	}
}
