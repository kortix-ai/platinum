package main

import "golang.org/x/sys/unix"

// setUserXattr tags a file with a user xattr, reporting whether the filesystem
// took it (tmpfs and ext4 do; some CI filesystems don't).
func setUserXattr(path string) bool {
	return unix.Setxattr(path, "user.platinum-test", []byte("1"), 0) == nil
}

func hasAnyXattr(path string) bool {
	n, err := unix.Listxattr(path, nil)
	return err == nil && n > 0
}
