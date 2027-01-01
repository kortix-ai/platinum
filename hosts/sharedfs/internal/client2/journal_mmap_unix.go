//go:build linux || darwin

package client2

import (
	"os"

	"golang.org/x/sys/unix"
)

func journalMmap(f *os.File, n int) ([]byte, error) {
	return unix.Mmap(int(f.Fd()), 0, n, unix.PROT_READ|unix.PROT_WRITE, unix.MAP_SHARED)
}

func journalMunmap(b []byte) { unix.Munmap(b) }
