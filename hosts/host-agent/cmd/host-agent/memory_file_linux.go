package main

import (
	"os"

	"golang.org/x/sys/unix"
)

// memoryFile is a file with this content that has no name on any disk. It is gone with
// the last process that has it open.
func memoryFile(name string, content []byte) (*os.File, error) {
	fd, err := unix.MemfdCreate(name, unix.MFD_CLOEXEC)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), name)
	if _, err := f.Write(content); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}
