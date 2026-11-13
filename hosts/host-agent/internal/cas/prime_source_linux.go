//go:build linux

package cas

import (
	"golang.org/x/sys/unix"
	"os"
)

func cloneSourceRange(dst, src *os.File, offset, length int64) error {
	return unix.IoctlFileCloneRange(int(dst.Fd()), &unix.FileCloneRange{
		Src_fd: int64(src.Fd()), Src_offset: uint64(offset), Src_length: uint64(length),
	})
}
