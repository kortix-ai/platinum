package cas

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestDiskPreflightMissingParentsRetainSpaceSafety(t *testing.T) {
	root := t.TempDir()
	var filesystem syscall.Statfs_t
	if err := syscall.Statfs(root, &filesystem); err != nil {
		t.Fatal(err)
	}
	available := int64(filesystem.Bavail) * int64(filesystem.Bsize)
	const margin = 256 << 20
	for _, path := range []string{
		filepath.Join(root, "image"),
		filepath.Join(root, "missing", "nested", "image"),
	} {
		// Both destinations are on the fixture's filesystem even though neither
		// image, and in the second case neither parent, exists yet.
		err := checkDiskSpace(path, 1)
		if (err == nil) != (available >= margin+1) {
			t.Fatalf("preflight disagrees with destination filesystem free space: available=%d err=%v", available, err)
		}
		if err := checkDiskSpace(path, available); err == nil {
			t.Fatal("preflight admitted an image consuming all free space without its safety margin")
		}
	}
	if _, err := os.Stat(filepath.Join(root, "missing")); !os.IsNotExist(err) {
		t.Fatalf("space preflight created or changed the missing destination: %v", err)
	}
}
