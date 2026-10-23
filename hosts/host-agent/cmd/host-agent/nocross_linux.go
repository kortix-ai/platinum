//go:build linux

package main

import (
	"errors"
	"fmt"

	"golang.org/x/sys/unix"
)

// openDirNoCross opens dirfd/name as a directory without crossing a mount:
// openat2's RESOLVE_NO_XDEV refuses (EXDEV) any mount point, binds of the same
// filesystem included, which the st_dev comparison alone cannot see. Kernels
// before 5.6 (ENOSYS), and seccomp profiles that deny openat2 (EPERM), fall back
// to a plain no-follow openat, where the caller's st_dev check is the guard.
func openDirNoCross(dirfd int, name string) (int, error) {
	const flags = unix.O_RDONLY | unix.O_DIRECTORY | unix.O_NOFOLLOW | unix.O_CLOEXEC
	fd, err := unix.Openat2(dirfd, name, &unix.OpenHow{
		Flags:   flags,
		Resolve: unix.RESOLVE_NO_XDEV | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_MAGICLINKS | unix.RESOLVE_BENEATH,
	})
	if errors.Is(err, unix.ENOSYS) || errors.Is(err, unix.EPERM) {
		return unix.Openat(dirfd, name, flags, 0)
	}
	return fd, err
}

// selfMountInfo is the mount table detachMountsUnder reads (test-injectable
// only in the sense that tests run real mounts; it is this process's view, and
// the agent and every build it runs share the host's root mount namespace).
const selfMountInfo = "/proc/self/mountinfo"

// detachMountsUnder lazily unmounts (MNT_DETACH) every mount at or beneath dir,
// deepest first, and returns how many it detached. It then re-reads the mount
// table: an error means a mount is still there and dir must not be removed.
//
// Only for trees whose mounts are by construction stale debris of a process
// that is gone (a SIGKILLed build's chroot /proc, /sys and /dev binds). A lazy
// unmount of a bind never touches the filesystem it was bound from; it only
// removes this view of it.
func detachMountsUnder(dir string) (int, error) {
	targets, err := mountTargetsUnder(selfMountInfo, dir)
	if err != nil {
		return 0, fmt.Errorf("read mount table: %w", err)
	}
	n := 0
	for _, t := range targets {
		err := unix.Unmount(t, unix.MNT_DETACH|unix.UMOUNT_NOFOLLOW)
		switch {
		case err == nil:
			n++
		case errors.Is(err, unix.EINVAL), errors.Is(err, unix.ENOENT):
			// Already gone: detached together with a mount stacked on it.
		default:
			return n, fmt.Errorf("detach %s: %w", t, err)
		}
	}
	if left, err := mountTargetsUnder(selfMountInfo, dir); err != nil {
		return n, fmt.Errorf("re-read mount table: %w", err)
	} else if len(left) > 0 {
		return n, fmt.Errorf("%d mount(s) still under %s after detaching (first %s)", len(left), dir, left[0])
	}
	return n, nil
}
