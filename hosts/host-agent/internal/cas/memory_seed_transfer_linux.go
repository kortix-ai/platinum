//go:build linux

package cas

import (
	"fmt"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

// O_TMPFILE keeps the verified inode private but permits one later link. An
// ordinary create+unlink cannot be linked again on Linux. Unsupported filesystems
// retain the existing unlinked, reflink-only seed.
func newMemorySeedFile(dir string) (*os.File, bool, error) {
	fd, err := unix.Open(dir, unix.O_TMPFILE|unix.O_RDWR|unix.O_CLOEXEC, 0600)
	if err == nil {
		return os.NewFile(uintptr(fd), filepath.Join(dir, ".memory-seed-anonymous")), true, nil
	}
	f, err := os.CreateTemp(dir, ".memory-seed-*")
	return f, false, err
}

func readonlyMemorySeed(f *os.File, linkable bool) (*os.File, error) {
	if !linkable {
		return os.Open(f.Name())
	}
	fd, err := unix.Open(fmt.Sprintf("/proc/self/fd/%d", f.Fd()), unix.O_RDONLY|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(fd), f.Name()), nil
}

func linkMemorySeed(f *os.File, path string) error {
	// Following our own descriptor also works without CAP_DAC_READ_SEARCH.
	return unix.Linkat(unix.AT_FDCWD, fmt.Sprintf("/proc/self/fd/%d", f.Fd()), unix.AT_FDCWD, path, unix.AT_SYMLINK_FOLLOW)
}
