package main

// A guest's root filesystem gets a journal before its cold boot.
//
// Templates are built journal-less (mkfs.ext4 -d), so a guest that goes down
// uncleanly (a kernel panic, which panic=-1 turns into a reboot; a reset;
// sysrq) comes back with whatever part of its metadata had reached the disk.
// fsync, which Postgres and SQLite call on every commit, writes a file's
// inode, extents and directory entry, but not the block and inode bitmaps;
// those wait for background writeback. A crash in between leaves inodes and
// blocks in use that the bitmaps call free, and the next boot, which mounts
// the root unchecked, hands them out again. Production 2026-10-06: every new
// convex-eval sandbox whose guest restarted ~50 s in carried multiply-claimed
// blocks and directory entries pointing at free inodes, and the backup gate
// refused every capture. Reproduced on dev with fsynced writes and
// `echo b > /proc/sysrq-trigger`. With a journal, the next mount replays it
// and the metadata is whole again.
//
// Only before a cold boot, and only on a filesystem marked clean. A VM
// restored from memory holds the old superblock and would write it back over
// the new one; a filesystem left unclean may already have the damage above,
// and allocating a journal from its bitmaps could hand out a live block.

import (
	"encoding/binary"
	"errors"
	"log"
	"os"
	"os/exec"
	"time"
)

const rootfsJournalMB = "16"

// ensureRootfsJournal journals an unmounted, clean, journal-less ext4 image.
// It never fails a boot: an image it does not journal boots as before.
func ensureRootfsJournal(sandboxID, img string) {
	sb, err := readExt4Superblock(img)
	if err != nil || sb.hasJournal() || !sb.clean() {
		return
	}
	t := time.Now()
	if out, err := exec.Command("tune2fs", "-O", "has_journal", "-J", "size="+rootfsJournalMB, img).CombinedOutput(); err != nil {
		log.Printf("[host-agent] %s rootfs journal: tune2fs: %v: %s (booting without one)", sandboxID, err, lastLine(string(out)))
		return
	}
	log.Printf("[host-agent] %s rootfs journal added (%s MB, %dms)", sandboxID, rootfsJournalMB, time.Since(t).Milliseconds())
}

type ext4Superblock []byte

// readExt4Superblock reads the primary superblock (1024 bytes at offset 1024).
func readExt4Superblock(img string) (ext4Superblock, error) {
	f, err := os.Open(img)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	sb := make([]byte, 1024)
	if _, err := f.ReadAt(sb, 1024); err != nil {
		return nil, err
	}
	if binary.LittleEndian.Uint16(sb[0x38:]) != 0xEF53 {
		return nil, errors.New("not an ext2/3/4 superblock")
	}
	return sb, nil
}

func (sb ext4Superblock) hasJournal() bool {
	return binary.LittleEndian.Uint32(sb[0x5C:])&0x4 != 0 // COMPAT_HAS_JOURNAL
}

// clean: s_state has VALID_FS and not ERROR_FS.
func (sb ext4Superblock) clean() bool {
	return binary.LittleEndian.Uint16(sb[0x3A:])&0x3 == 0x1
}
