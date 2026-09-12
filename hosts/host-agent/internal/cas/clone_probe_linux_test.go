//go:build linux

package cas

import (
	"os"

	"golang.org/x/sys/unix"
)

// reflinkProbe answers "can this filesystem reflink at all" WITHOUT going
// through cloneChunkInto. That independence is the whole point: a probe built
// on the code under test is self-consistent, so a cloneChunkInto that has
// stopped working entirely (wrong ioctl number, wrong struct, an early return
// someone added) reports "no reflink here" and every assertion politely agrees.
// x/sys/unix is already a direct dependency and its FICLONERANGE binding is
// maintained upstream, which makes it the oracle: if the kernel will clone for
// x/sys and not for us, that is our bug and the test says so.
func reflinkProbe(dst *os.File, srcPath string, srcLen, dstOffset int64) error {
	src, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer src.Close()
	return unix.IoctlFileCloneRange(int(dst.Fd()), &unix.FileCloneRange{
		Src_fd:      int64(src.Fd()),
		Src_offset:  0,
		Src_length:  uint64(srcLen),
		Dest_offset: uint64(dstOffset),
	})
}
