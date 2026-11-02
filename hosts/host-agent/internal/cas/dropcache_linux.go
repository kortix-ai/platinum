//go:build linux

package cas

import (
	"os"

	"golang.org/x/sys/unix"
)

// dropReadCache drops [off, off+n) of f from the page cache. The pages were
// just read, so they are clean and go at once; an error leaves them cached.
func dropReadCache(f *os.File, off, n int64) {
	_ = unix.Fadvise(int(f.Fd()), off, n, unix.FADV_DONTNEED)
}
