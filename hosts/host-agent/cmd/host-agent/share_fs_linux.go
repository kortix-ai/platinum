//go:build linux

package main

import (
	"errors"

	"golang.org/x/sys/unix"
)

var errNoOpenat2 = errors.New("openat2 unavailable")

// O_PATH: stat must not open the target for reading (a guest-planted FIFO
// would block the open).
const statOpenFlags = unix.O_PATH

// openat2Beneath resolves rel strictly beneath dirfd. In-share symlinks are
// followed; any resolution that would leave dirfd (absolute symlink, ..
// through a symlink, magic /proc links) fails with EXDEV/ELOOP.
func openat2Beneath(dirfd int, rel string, flags int, mode uint32) (int, error) {
	how := &unix.OpenHow{
		Flags:   uint64(flags),
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_MAGICLINKS,
	}
	if flags&unix.O_CREAT != 0 {
		how.Mode = uint64(mode)
	}
	for attempt := 0; ; attempt++ {
		fd, err := unix.Openat2(dirfd, rel, how)
		switch {
		case err == nil:
			return fd, nil
		case errors.Is(err, unix.ENOSYS):
			return -1, errNoOpenat2 // pre-5.6 kernel: caller falls back to the no-follow walk
		case errors.Is(err, unix.EAGAIN) && attempt < 16:
			continue // a concurrent rename inside the tree; the kernel asks us to retry
		default:
			return -1, err
		}
	}
}
