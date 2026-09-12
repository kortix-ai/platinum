//go:build !linux

package cas

// Non-Linux stub. FICLONERANGE is a Linux ioctl; hosts are Linux-only, but the
// package is compiled on developer macOS for tests, so cloning simply reports
// "unsupported" there and every caller falls back to writing bytes.

import (
	"errors"
	"os"
)

var errCloneUnsupported = errors.New("cas: extent cloning unsupported on this platform")

func cloneChunkInto(dst *os.File, chunkPath string, srcLen int64, dstOffset int64) error {
	return errCloneUnsupported
}
