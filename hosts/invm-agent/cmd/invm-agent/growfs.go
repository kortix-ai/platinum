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
	"encoding/binary"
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

// doGrowRootfsTo grows the root ext4 to exactly bytes, never past its
// device. A root-volume disk is built bigger than its filesystem (host-agent
// disk_grow.go growRootDisk), so filling the device is not the goal there.
func doGrowRootfsTo(bytes int64) resp {
	if bytes <= 0 {
		return resp{OK: false, Error: "grow_rootfs_to: bytes must be positive"}
	}
	if err := growFSTo("/", uint64(bytes)); err != nil {
		return resp{OK: false, Error: err.Error()}
	}
	return doDiskStats()
}

// growFS grows the ext4 mounted at mnt to the size of the block device under it.
func growFS(mnt string) error { return growFSTo(mnt, 0) }

// growFSTo grows the ext4 mounted at mnt to limit bytes, or to its block
// device's size when limit is 0 or past it.
func growFSTo(mnt string, limit uint64) error {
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
	size := sectors * 512
	if limit > 0 && limit < size {
		size = limit
	}
	blocks := size / uint64(fs.Bsize)
	if have, err := ext4BlocksOf(st.Dev); err == nil && have >= blocks {
		// Already that size: no ioctl. A resize with nothing to add still
		// rewrites the superblock and every backup of it (the kernel's
		// resize end updates their overhead count), and journals the
		// superblock: on a volume, ten 1 MiB blocks committed by every
		// writable mount that changed nothing.
		return nil
	}
	f, err := os.Open(mnt)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, f.Fd(), ext4IocResizeFS, uintptr(unsafe.Pointer(&blocks))); errno != 0 {
		// Asked for less than the filesystem already has: ext4 never shrinks
		// online (EINVAL), and there is nothing to grow.
		if errno == unix.EINVAL && limit > 0 && fs.Blocks >= blocks {
			return nil
		}
		return fmt.Errorf("grow %s to %d blocks: %w", mnt, blocks, errno)
	}
	return nil
}

// ext4BlocksOf reads the block count from the superblock of the block device
// dev (a stat's st_dev). The read goes through the device's page cache, which
// is where the mounted filesystem keeps its superblock, so it sees the count
// the filesystem has now.
func ext4BlocksOf(dev uint64) (uint64, error) {
	ue, err := os.ReadFile(fmt.Sprintf("/sys/dev/block/%d:%d/uevent", unix.Major(dev), unix.Minor(dev)))
	if err != nil {
		return 0, err
	}
	name := ""
	for _, l := range strings.Split(string(ue), "\n") {
		if v, ok := strings.CutPrefix(l, "DEVNAME="); ok {
			name = v
		}
	}
	if name == "" || strings.Contains(name, "..") {
		return 0, fmt.Errorf("no device name for %d:%d", unix.Major(dev), unix.Minor(dev))
	}
	f, err := os.Open("/dev/" + name)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	sb := make([]byte, 1024)
	if _, err := f.ReadAt(sb, 1024); err != nil {
		return 0, err
	}
	return ext4SuperBlocks(sb)
}

// ext4SuperBlocks is s_blocks_count of an ext4 superblock (fs/ext4/ext4.h).
func ext4SuperBlocks(sb []byte) (uint64, error) {
	if len(sb) < 0x158 || binary.LittleEndian.Uint16(sb[0x38:]) != unix.EXT4_SUPER_MAGIC {
		return 0, fmt.Errorf("not an ext4 superblock")
	}
	n := uint64(binary.LittleEndian.Uint32(sb[0x04:]))
	if binary.LittleEndian.Uint32(sb[0x60:])&0x80 != 0 { // INCOMPAT_64BIT
		n |= uint64(binary.LittleEndian.Uint32(sb[0x150:])) << 32
	}
	return n, nil
}
