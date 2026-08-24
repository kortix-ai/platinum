//go:build !linux

package main

import "fmt"

// The host agent is deployed only on Linux.  Keeping the unsupported target
// explicit lets unit tests compile on a developer Mac without pretending a
// Darwin fsync can prove the Linux FUSE durability barrier.
func syncSharedVolumeMount(path string) error {
	return fmt.Errorf("shared-volume syncfs is only supported on Linux (%s)", path)
}
