//go:build !linux

package fs

import "syscall"

func dup3(oldfd, newfd int) error { return syscall.Dup2(oldfd, newfd) }
