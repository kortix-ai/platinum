//go:build linux

package main

import (
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// syncSharedVolumeMount makes the FUSE filesystem acknowledge every dirty
// write through its VFS stack.  On rclone this drives its write-back cache to
// the configured object store; a plain host sync is not a sufficient ordering
// point because it can return after merely flushing rclone's local cache files.
func syncSharedVolumeMount(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("open shared-volume FUSE mount: %w", err)
	}
	defer f.Close()
	if err := unix.Syncfs(int(f.Fd())); err != nil {
		return fmt.Errorf("syncfs shared-volume FUSE mount: %w", err)
	}
	return nil
}
