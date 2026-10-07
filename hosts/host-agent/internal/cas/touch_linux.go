//go:build linux

package cas

import "golang.org/x/sys/unix"

// touchChunkAtime sets the chunk's atime to now and leaves its mtime alone.
func touchChunkAtime(p string) {
	_ = unix.UtimesNanoAt(unix.AT_FDCWD, p, []unix.Timespec{{Nsec: unix.UTIME_NOW}, {Nsec: unix.UTIME_OMIT}}, 0)
}
