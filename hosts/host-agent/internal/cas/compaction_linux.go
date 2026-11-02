//go:build linux

package cas

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	compactionReserve = int64(256 << 20)
	fsIocFiemap       = 0xc020660b
	fiemapFlagSync    = 0x0001
	fiemapExtentLast  = 0x00000001
	fiemapMaxExtents  = 256

	ioprioWhoProcess = 1
	ioprioClassIdle  = 3
	ioprioClassShift = 13
)

type fiemapHeader struct {
	start, length                             uint64
	flags, mappedExtents, extentCount, unused uint32
}

type fiemapExtent struct {
	logical, physical, length uint64
	reserved64                [2]uint64
	flags                     uint32
	reserved                  [3]uint32
}

type fiemapRequest struct {
	header  fiemapHeader
	extents [fiemapMaxExtents]fiemapExtent
}

// lowerCompactionIOPriority is the in-package counterpart of the host's
// LowerIOPriority callback. ioprio_set targets a thread, so keep this goroutine
// pinned for the whole sequential rewrite and release it through the same
// unlock convention used by materialize and upload workers.
func lowerCompactionIOPriority() (bool, func()) {
	runtime.LockOSThread()
	// Restore before unpinning. Linux I/O priority is per thread, and a thread
	// released still IDLE carries the class to whatever goroutine (and exec'd
	// subprocess) runs on it next: prod hosts had 89-98% of host-agent threads
	// stuck IDLE from exactly this pattern. If the restore fails, stay pinned so
	// Go discards the thread when this goroutine exits.
	previous, _, errno := syscall.Syscall(syscall.SYS_IOPRIO_GET, ioprioWhoProcess, 0, 0)
	if errno != 0 {
		return false, runtime.UnlockOSThread
	}
	if _, _, errno = syscall.Syscall(syscall.SYS_IOPRIO_SET, ioprioWhoProcess, 0, ioprioClassIdle<<ioprioClassShift); errno != 0 {
		return false, runtime.UnlockOSThread
	}
	return true, func() {
		if _, _, errno := syscall.Syscall(syscall.SYS_IOPRIO_SET, ioprioWhoProcess, 0, previous); errno == 0 {
			runtime.UnlockOSThread()
		}
	}
}

func compactTemplateFile(ctx context.Context, rootfsPath string, lowerIO func() (bool, func())) (compactionResult, error) {
	return compactTemplateFileBeforeRename(ctx, rootfsPath, lowerIO, nil)
}

func templateFileExtents(rootfsPath string) (int, error) {
	file, err := os.Open(rootfsPath)
	if err != nil {
		return 0, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return 0, err
	}
	return countFileExtents(file, info.Size())
}

// compactTemplateFileBeforeRename exposes only the commit boundary to tests.
// Production always passes nil; the seam proves errors and interruption before
// the atomic rename cannot disturb the materialized inode.
func compactTemplateFileBeforeRename(ctx context.Context, rootfsPath string, lowerIO func() (bool, func()), beforeRename func(string) error) (result compactionResult, retErr error) {
	result.extentsBefore, result.extentsAfter = -1, -1
	if lowerIO != nil {
		if _, unlock := lowerIO(); unlock != nil {
			defer unlock()
		}
	}

	src, err := os.Open(rootfsPath)
	if err != nil {
		return result, err
	}
	defer src.Close()
	srcInfo, err := src.Stat()
	if err != nil {
		return result, err
	}
	result.bytes = srcInfo.Size()
	if extents, err := countFileExtents(src, srcInfo.Size()); err == nil {
		result.extentsBefore = extents
	}

	stat, ok := srcInfo.Sys().(*syscall.Stat_t)
	if !ok {
		return result, fmt.Errorf("stat %s: missing Stat_t", rootfsPath)
	}
	allocated := stat.Blocks * 512
	var fs syscall.Statfs_t
	if err := syscall.Fstatfs(int(src.Fd()), &fs); err != nil {
		return result, fmt.Errorf("statfs %s: %w", rootfsPath, err)
	}
	available := int64(fs.Bavail) * int64(fs.Bsize)
	const maxInt64 = int64(^uint64(0) >> 1)
	if allocated > (maxInt64-compactionReserve)/2 {
		result.skipped = fmt.Sprintf("free_space available=%d required=overflow allocated=%d", available, allocated)
		return result, nil
	}
	required := 2*allocated + compactionReserve
	if available < required {
		result.skipped = fmt.Sprintf("free_space available=%d required=%d allocated=%d", available, required, allocated)
		return result, nil
	}

	dir := filepath.Dir(rootfsPath)
	dirFile, err := os.Open(dir)
	if err != nil {
		return result, err
	}
	defer dirFile.Close()
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(rootfsPath)+".compact-*")
	if err != nil {
		return result, err
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()
	if err := tmp.Chmod(srcInfo.Mode().Perm()); err != nil {
		return result, err
	}
	if err := tmp.Truncate(srcInfo.Size()); err != nil {
		return result, err
	}
	if err := copySparse(ctx, tmp, src, srcInfo.Size()); err != nil {
		return result, err
	}
	if err := tmp.Sync(); err != nil {
		return result, err
	}
	if err := verifySparseCopy(ctx, src, tmp, srcInfo.Size()); err != nil {
		return result, err
	}
	if extents, err := countFileExtents(tmp, srcInfo.Size()); err == nil {
		result.extentsAfter = extents
	}
	if err := tmp.Close(); err != nil {
		return result, err
	}

	// A newer materialization may have atomically published while this slow
	// rewrite was running. Never let compacting the old inode roll that newer
	// generation back over the path.
	current, err := os.Stat(rootfsPath)
	if err != nil {
		return result, err
	}
	if !os.SameFile(srcInfo, current) {
		return result, errors.New("rootfs changed during compaction")
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if beforeRename != nil {
		if err := beforeRename(tmpPath); err != nil {
			return result, err
		}
	}
	if err := os.Rename(tmpPath, rootfsPath); err != nil {
		return result, err
	}
	if err := dirFile.Sync(); err != nil {
		return result, fmt.Errorf("fsync directory %s: %w", dir, err)
	}
	return result, nil
}

func copySparse(ctx context.Context, dst, src *os.File, size int64) error {
	buf := make([]byte, 4<<20)
	for cursor := int64(0); cursor < size; {
		data, err := unix.Seek(int(src.Fd()), cursor, unix.SEEK_DATA)
		if errors.Is(err, unix.ENXIO) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("SEEK_DATA at %d: %w", cursor, err)
		}
		if data >= size {
			return nil
		}
		hole, err := unix.Seek(int(src.Fd()), data, unix.SEEK_HOLE)
		if errors.Is(err, unix.ENXIO) {
			hole = size
		} else if err != nil {
			return fmt.Errorf("SEEK_HOLE at %d: %w", data, err)
		}
		if hole > size {
			hole = size
		}
		for off := data; off < hole; {
			if err := ctx.Err(); err != nil {
				return err
			}
			n := int64(len(buf))
			if remain := hole - off; remain < n {
				n = remain
			}
			read, err := src.ReadAt(buf[:n], off)
			if err != nil && err != io.EOF {
				return err
			}
			if read == 0 {
				return io.ErrUnexpectedEOF
			}
			written := 0
			for written < read {
				w, err := dst.WriteAt(buf[written:read], off+int64(written))
				if err != nil {
					return err
				}
				if w == 0 {
					return io.ErrShortWrite
				}
				written += w
			}
			off += int64(read)
		}
		cursor = hole
	}
	return nil
}

func verifySparseCopy(ctx context.Context, src, dst *os.File, size int64) error {
	left := make([]byte, 4<<20)
	right := make([]byte, len(left))
	for cursor := int64(0); cursor < size; {
		data, hole, err := nextDataRange(src, cursor, size)
		if err != nil {
			return err
		}
		gotData, gotHole, err := nextDataRange(dst, cursor, size)
		if err != nil {
			return err
		}
		if data != gotData || hole != gotHole {
			return fmt.Errorf("sparse layout differs at offset %d: source data=[%d,%d) compacted data=[%d,%d)",
				cursor, data, hole, gotData, gotHole)
		}
		if data == size {
			return nil
		}
		for off := data; off < hole; {
			if err := ctx.Err(); err != nil {
				return err
			}
			n := int64(len(left))
			if remain := hole - off; remain < n {
				n = remain
			}
			read, err := src.ReadAt(left[:n], off)
			if err != nil && err != io.EOF {
				return err
			}
			if read != int(n) {
				return io.ErrUnexpectedEOF
			}
			read, err = dst.ReadAt(right[:n], off)
			if err != nil && err != io.EOF {
				return err
			}
			if read != int(n) {
				return io.ErrUnexpectedEOF
			}
			if !bytes.Equal(left[:n], right[:n]) {
				return fmt.Errorf("byte verification failed at offset %d", off)
			}
			// Both copies of this range are done with. A sandbox reflinks the
			// template into its own inode and never reads this one's page cache,
			// so keeping it only evicted what running and stopped sandboxes use:
			// prod 2026-10-29, 15 compactions an hour on one host read 246 GiB.
			// dst is synced (tmp.Sync before this), so its pages are clean.
			dropReadCache(src, off, n)
			dropReadCache(dst, off, n)
			off += n
		}
		cursor = hole
	}
	return nil
}

func nextDataRange(file *os.File, cursor, size int64) (int64, int64, error) {
	data, err := unix.Seek(int(file.Fd()), cursor, unix.SEEK_DATA)
	if errors.Is(err, unix.ENXIO) {
		return size, size, nil
	}
	if err != nil {
		return 0, 0, err
	}
	if data >= size {
		return size, size, nil
	}
	hole, err := unix.Seek(int(file.Fd()), data, unix.SEEK_HOLE)
	if errors.Is(err, unix.ENXIO) || hole > size {
		hole = size
	} else if err != nil {
		return 0, 0, err
	}
	return data, hole, nil
}

func countFileExtents(file *os.File, size int64) (int, error) {
	if size == 0 {
		return 0, nil
	}
	count := 0
	for start := uint64(0); start < uint64(size); {
		req := fiemapRequest{header: fiemapHeader{
			start: start, length: uint64(size) - start, flags: fiemapFlagSync, extentCount: fiemapMaxExtents,
		}}
		if _, _, errno := unix.Syscall(unix.SYS_IOCTL, file.Fd(), fsIocFiemap, uintptr(unsafe.Pointer(&req))); errno != 0 {
			return count, errno
		}
		n := int(req.header.mappedExtents)
		if n == 0 {
			return count, nil
		}
		if n > fiemapMaxExtents {
			n = fiemapMaxExtents
		}
		count += n
		last := req.extents[n-1]
		if last.flags&fiemapExtentLast != 0 {
			return count, nil
		}
		next := last.logical + last.length
		if next <= start {
			return count, errors.New("FIEMAP made no progress")
		}
		start = next
	}
	return count, nil
}
