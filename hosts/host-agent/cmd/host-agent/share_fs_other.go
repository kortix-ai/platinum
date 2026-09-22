//go:build !linux

package main

import (
	"errors"

	"golang.org/x/sys/unix"
)

var errNoOpenat2 = errors.New("openat2 unavailable")

const statOpenFlags = unix.O_RDONLY | unix.O_NONBLOCK

// openat2Beneath has no equivalent off Linux; openBeneath falls back to the
// O_NOFOLLOW component walk.
func openat2Beneath(int, string, int, uint32) (int, error) {
	return -1, errNoOpenat2
}
