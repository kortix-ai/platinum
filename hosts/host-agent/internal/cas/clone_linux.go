//go:build linux

package cas

// Extent cloning (reflink) for chunk → assembled-file materialization.
//
// The materializer's job is to place chunk bytes at their offsets in a target
// file. Those bytes already exist on disk, in the local chunk cache, on the
// same filesystem. Copying them a second time is pure waste: it burns write
// bandwidth, doubles the space the template occupies, and puts an fsync of the
// whole file on the spawn path.
//
// FICLONERANGE asks the filesystem to point the destination's extents at the
// source's instead. On XFS with reflink=1 (what infra/01-bootstrap.sh creates)
// this is a metadata update — the data blocks are shared copy-on-write until
// something writes to them. Measured on an 8 GiB / 8192-chunk template:
// pwrite+fsync 10.5 s and +8 GiB of disk, clone 0.12 s and +0 bytes, with a
// byte-identical result.
//
// The trade is read fragmentation: 8192 clones landed as ~618 extents versus 4
// for the copied file, and sequential read fell ~25% (2.4 → 1.8 GB/s) on the
// test rig. Assembly is on the spawn critical path and whole-file sequential
// reads are not, so the trade is worth taking — but it is the number to watch
// if boot latency regresses.
//
// EVERY failure path falls back to the pwrite. Cloning is an optimization; the
// copy is the contract. Non-reflink filesystems (ext4), a chunk on a different
// device, a partial trailing chunk that isn't block-aligned, an older kernel —
// all of them simply return an error here and the caller writes bytes instead.

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

// FICLONERANGE — _IOW(0x94, 13, struct file_clone_range). The constant is
// architecture-independent on every platform we run (the struct is fixed-width).
const ficloneRange = 0x4020940D

// fileCloneRange mirrors the kernel's struct file_clone_range. Field order and
// widths are load-bearing: this is passed straight to ioctl(2).
type fileCloneRange struct {
	srcFd      int64
	srcOffset  uint64
	srcLength  uint64
	destOffset uint64
}

// cloneChunkInto points dst's extents at the chunk file's, placing srcLen bytes
// at dstOffset. Returns an error when the filesystem, kernel, alignment or
// device layout won't allow it — the caller must fall back to writing bytes.
//
// srcLen is the chunk's full length; a clone is all-or-nothing, so a short
// clone is impossible by construction (unlike a write, which can be partial).
func cloneChunkInto(dst *os.File, chunkPath string, srcLen int64, dstOffset int64) error {
	src, err := os.Open(chunkPath)
	if err != nil {
		return err
	}
	defer src.Close()

	// The cached file must be EXACTLY srcLen. Cloning srcLen from a shorter file
	// already fails, but from a LONGER one it succeeds by taking the prefix —
	// which would quietly assemble bytes from a corrupt cache entry and skip
	// fetchChunk's length-mismatch recovery (delete the file, refetch from S3).
	// One fstat keeps that guard while preserving the no-data-read fast path.
	fi, err := src.Stat()
	if err != nil {
		return err
	}
	if fi.Size() != srcLen {
		return fmt.Errorf("cas: cached chunk %s is %d bytes, want %d", chunkPath, fi.Size(), srcLen)
	}

	arg := fileCloneRange{
		srcFd:      int64(src.Fd()),
		srcOffset:  0,
		srcLength:  uint64(srcLen),
		destOffset: uint64(dstOffset),
	}
	// runtime.KeepAlive isn't needed: arg is addressable stack memory that
	// stays live across the call, and src is kept alive by the deferred Close.
	if _, _, errno := syscall.Syscall(
		syscall.SYS_IOCTL, dst.Fd(), uintptr(ficloneRange), uintptr(unsafe.Pointer(&arg)),
	); errno != 0 {
		return errno
	}
	return nil
}
