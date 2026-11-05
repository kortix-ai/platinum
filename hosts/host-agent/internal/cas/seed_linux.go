//go:build linux

package cas

import (
	"golang.org/x/sys/unix"
	"os"
	"syscall"
)

func cloneSeed(dst, src *os.File) error { return unix.IoctlFileClone(int(dst.Fd()), int(src.Fd())) }
func clearSeedRange(dst *os.File, off, length int64) error {
	return unix.Fallocate(int(dst.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, off, length)
}
func seedChangeTime(fi os.FileInfo) int64 { return fi.Sys().(*syscall.Stat_t).Ctim.Nano() }
func seedFingerprint(fi os.FileInfo) seedVersion {
	st := fi.Sys().(*syscall.Stat_t)
	return seedVersion{Device: uint64(st.Dev), Inode: st.Ino, Size: fi.Size(), Modified: fi.ModTime().UnixNano(), Changed: st.Ctim.Nano()}
}
