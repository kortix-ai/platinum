package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// statfsDataRoot is syscall.Statfs(dataRoot) with free space that holds when
// the data root is a filesystem image on a loop device.
//
// A sparse image file can be as large as the disk that holds it, or larger,
// and that disk is often shared (registry, caches). The inner filesystem then
// reports space the outer disk no longer has. On RedFox (2026-11-05) the inner
// XFS read 74% used while the NVMe under data.xfs was 97% full with 67 GiB left:
// the 85% reclaim valve, the headroom floor and the control plane's cordon and
// page (fed by presence) all read the inner number, so none of them fired, and
// the next writes would have failed with ENOSPC inside every guest at once.
//
// Every data-disk check goes through here so they all see the same, true
// number. Blocks (the size) is the inner filesystem's; Bavail and Bfree are
// capped at what can actually be written.
func statfsDataRoot(st *syscall.Statfs_t) error {
	if err := syscall.Statfs(dataRoot, st); err != nil {
		return err
	}
	if b, ok := loopBacking(dataRoot); ok {
		capToBackingDisk(st, b)
	}
	return nil
}

// backingSpace is the disk under a loop-backed data root.
type backingSpace struct {
	outerAvail int64 // bytes free on the filesystem that holds the image file
	fileAlloc  int64 // bytes the image file already occupies there
}

// loopBacking reads the image behind path's loop device. A variable so tests
// choose the host. ok is false when path is not on a file-backed loop device,
// or anything about it is unreadable; the inner numbers then stand alone.
var loopBacking = readLoopBacking

func readLoopBacking(path string) (backingSpace, bool) {
	var s syscall.Stat_t
	if err := syscall.Stat(path, &s); err != nil {
		return backingSpace{}, false
	}
	dev := uint64(s.Dev)
	raw, err := os.ReadFile(fmt.Sprintf("/sys/dev/block/%d:%d/loop/backing_file", unix.Major(dev), unix.Minor(dev)))
	if err != nil {
		return backingSpace{}, false
	}
	file := strings.TrimSuffix(strings.TrimSpace(string(raw)), " (deleted)")
	var fs syscall.Stat_t
	if err := syscall.Stat(file, &fs); err != nil {
		return backingSpace{}, false
	}
	var outer syscall.Statfs_t
	if err := syscall.Statfs(filepath.Dir(file), &outer); err != nil {
		return backingSpace{}, false
	}
	return backingSpace{
		outerAvail: int64(outer.Bavail) * int64(outer.Bsize),
		fileAlloc:  int64(fs.Blocks) * 512,
	}, true
}

// capToBackingDisk lowers st's free counts to what can be written without the
// image file outgrowing its disk: the outer disk's free space plus the blocks
// the file already owns that the inner filesystem does not use (freed but not
// yet trimmed, or preallocated). A fully preallocated image is never capped.
func capToBackingDisk(st *syscall.Statfs_t, b backingSpace) {
	bsize := int64(st.Bsize)
	if bsize <= 0 {
		return
	}
	innerUsed := (int64(st.Blocks) - int64(st.Bfree)) * bsize
	writable := b.outerAvail + max(b.fileAlloc-innerUsed, 0)
	limit := uint64(max(writable, 0) / bsize)
	if st.Bavail > limit {
		st.Bavail = limit
	}
	if st.Bfree > limit {
		st.Bfree = limit
	}
}
