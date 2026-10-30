//go:build linux

package vold

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// fsIocFiemap is FS_IOC_FIEMAP, _IOWR('f', 11, struct fiemap).
const fsIocFiemap = 0xc020660b

// fiemapReq is struct fiemap with room for cloneMaxExtents+1 extents.
type fiemapReq struct {
	start, length                  uint64
	flags, mapped, count, reserved uint32
	extents                        [cloneMaxExtents + 1]struct {
		logical, physical, length uint64
		reserved64                [2]uint64
		flags                     uint32
		reserved                  [3]uint32
	}
}

// rangeExtents counts the extents f's range [off, off+n) is in, up to max
// (at most cloneMaxExtents+1), delayed-allocation ones included. It does
// not write anything back (no FIEMAP_FLAG_SYNC), and on XFS it takes the
// inode's lock shared only.
func rangeExtents(f *os.File, off, n int64, max int) (int, error) {
	var req fiemapReq
	req.start, req.length = uint64(off), uint64(n)
	req.count = uint32(min(max, len(req.extents)))
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), fsIocFiemap, uintptr(unsafe.Pointer(&req))); errno != 0 {
		return 0, errno
	}
	return int(req.mapped), nil
}

// cloneRange points dst's first n bytes at src's extents from off
// (FICLONERANGE). On XFS with reflink=1 it is a metadata update: no data is
// written, and the extents stay shared copy-on-write, so a later write,
// punch or truncate of src leaves dst as it was.
func cloneRange(dst, src *os.File, off, n int64) error {
	return unix.IoctlFileCloneRange(int(dst.Fd()), &unix.FileCloneRange{
		Src_fd: int64(src.Fd()), Src_offset: uint64(off), Src_length: uint64(n)})
}

// cloneUnsupported reports a clone error that every later clone between the
// same filesystems would hit too: no reflink there, or two filesystems.
func cloneUnsupported(err error) bool {
	return errors.Is(err, unix.EOPNOTSUPP) || errors.Is(err, unix.EXDEV) || errors.Is(err, unix.EINVAL) ||
		errors.Is(err, unix.ENOTTY) || errors.Is(err, unix.ENOSYS)
}

// insertClone stores the n bytes of src at off as block sha by reflinking
// them into the cache file rather than writing them. The caller has read
// those bytes and hashed them to sha, and src does not change under it (a
// frozen epoch's overlay). It reports whether the block is now in the
// cache; a block the admit hook refuses is not, without an error. Any error
// means nothing was stored and the caller may copy the block instead.
func (l *L1) insertClone(org, sha string, src *os.File, off, n int64) (bool, error) {
	key := l1Key(org, sha)
	if l.lookup(key) != nil {
		return true, nil
	}
	if !l.admits() {
		l.Refused.Add(1)
		return false, nil
	}
	p := l.path(key)
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return false, err
	}
	tmp := fmt.Sprintf("%s.tmp.%d", p, time.Now().UnixNano())
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return false, err
	}
	clone := l.clone
	if clone == nil {
		clone = cloneRange
	}
	t0 := time.Now()
	err = clone(f, src, off, n)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = os.Rename(tmp, p)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return false, err
	}
	l.wrote(time.Since(t0))
	l.adopt(key, n, false)
	l.maybeEvict()
	return true, nil
}
