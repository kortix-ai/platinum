//go:build !linux

package client2

// syncHandle: file handles are Linux's (kernelsync_linux.go).
func syncHandle(string, uint64) error { return errNoHandle }
