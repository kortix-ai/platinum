package pagecache

import (
	"os"

	"golang.org/x/sys/unix"
)

func drop(f *os.File, off, n int64) {
	if f != nil {
		unix.Fadvise(int(f.Fd()), off, n, unix.FADV_DONTNEED)
	}
}

func writeBehind(f *os.File, end int64) {
	if f == nil || end <= 0 {
		return
	}
	fd := int(f.Fd())
	// start writing out the newest window (no wait)
	unix.SyncFileRange(fd, max(end-Window, 0), Window, unix.SYNC_FILE_RANGE_WRITE)
	if end <= Window {
		return
	}
	// the window before it: wait for its writeback, then drop its pages
	lo := max(end-2*Window, 0)
	n := end - Window - lo
	unix.SyncFileRange(fd, lo, n, unix.SYNC_FILE_RANGE_WAIT_BEFORE|unix.SYNC_FILE_RANGE_WRITE|unix.SYNC_FILE_RANGE_WAIT_AFTER)
	unix.Fadvise(fd, lo, n, unix.FADV_DONTNEED)
}
