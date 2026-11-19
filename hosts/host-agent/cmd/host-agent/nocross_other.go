//go:build !linux

package main

import "golang.org/x/sys/unix"

// openDirNoCross off Linux (developer machines): no openat2, so the caller's
// st_dev comparison is the only guard. The agent mounts nothing here.
func openDirNoCross(dirfd int, name string) (int, error) {
	return unix.Openat(dirfd, name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
}

// detachMountsUnder is a no-op off Linux: neither the agent nor the builds it
// runs make mounts on a developer machine.
func detachMountsUnder(string) (int, error) { return 0, nil }
