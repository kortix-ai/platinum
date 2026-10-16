package main

// Online growth of the root filesystem.
//
// The host can grow a running guest's root disk (host-agent disk_grow.go:
// Cloud Hypervisor resize-disk). The kernel then reports the new capacity, and
// this grows the mounted ext4 to fill it with the one ioctl `resize2fs` uses
// for an online grow, so an image needs no e2fsprogs. Growing to the size the
// filesystem already has is a no-op, which is what the host relies on to ask
// whether this agent can grow at all before it grows the disk.

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/unix"
)

const ext4IocResizeFS = 0x40086610 // EXT4_IOC_RESIZE_FS = _IOW('f', 16, __u64), linux/fs/ext4/ext4.h

func doGrowRootfs() resp {
	if err := growFS("/"); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return doDiskStats()
}

// growFS grows the ext4 mounted at mnt to the size of the block device under it.
func growFS(mnt string) error {
	var st unix.Stat_t
	if err := unix.Stat(mnt, &st); err != nil {
		return err
	}
	b, err := os.ReadFile(fmt.Sprintf("/sys/dev/block/%d:%d/size", unix.Major(uint64(st.Dev)), unix.Minor(uint64(st.Dev))))
	if err != nil {
		return err
	}
	sectors, err := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
	if err != nil {
		return err
	}
	var fs unix.Statfs_t
	if err := unix.Statfs(mnt, &fs); err != nil {
		return err
	}
	if fs.Type != unix.EXT4_SUPER_MAGIC {
		return fmt.Errorf("%s is not ext4 (type %#x)", mnt, fs.Type)
	}
	blocks := sectors * 512 / uint64(fs.Bsize)
	f, err := os.Open(mnt)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), ext4IocResizeFS, uintptr(unsafe.Pointer(&blocks))); errno != 0 {
		return fmt.Errorf("grow %s to %d blocks: %w", mnt, blocks, errno)
	}
	return nil
}
