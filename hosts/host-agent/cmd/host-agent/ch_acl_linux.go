//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// aclRead returns path's access ACL: its xattr when it has one, else the
// minimal ACL its mode bits describe. A symlink is refused: the kernel keeps no
// ACL on one, and following it would grant whatever it points at.
func aclRead(path string) (posixACL, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("%s is a symlink; no ACL", path)
	}
	buf := make([]byte, 4096)
	for {
		n, err := unix.Lgetxattr(path, aclXattrName, buf)
		if errors.Is(err, unix.ERANGE) && len(buf) < 1<<20 {
			buf = make([]byte, len(buf)*4)
			continue
		}
		if errors.Is(err, unix.ENODATA) {
			return aclFromMode(fi.Mode()), nil
		}
		if err != nil {
			return nil, err
		}
		return parseACL(buf[:n])
	}
}

// aclWrite stores a as path's access ACL. The kernel validates it and keeps the
// mode's group bits equal to the mask; a minimal ACL removes the xattr and
// leaves plain mode bits.
func aclWrite(path string, a posixACL) error {
	fi, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if fi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s is a symlink; no ACL", path)
	}
	return unix.Lsetxattr(path, aclXattrName, a.normalize().encode(), 0)
}
