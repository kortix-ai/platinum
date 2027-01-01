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
//
// Every tool here runs in the guestfs jail (guestfs_jail.go): before a cold
// boot of a kept rootfs, the image is the guest's.
//
// The journal is 64 MB because a live disk grow (disk_grow.go) runs inside
// it. The kernel adds each batch of new block groups in ONE journal handle of
// about 5 + s_reserved_gdt_blocks credits (ext4_flex_group_add), and jbd2
// refuses a handle bigger than a quarter of the journal (start_this_handle).
// Templates are mkfs'd at the size of their content, so mkfs reserves GDT
// blocks for 1024x that: a Kortix rootfs carries 1022. A 16 MB journal allows
// 1018. Production 2026-10-07: every Kortix session's grow failed with
// "JBD2: resize2fs wants too many credits credits:1028 rsv_credits:0
// max:1018" and the guest rolled the resize back, at any fill level. 64 MB
// allows ~4078, more than the 1024 reserved GDT blocks a 4 KiB filesystem
// can have. A journal smaller than that is replaced. A stopped sandbox's
// filesystem was frozen, not unmounted, so its journal is still flagged for
// recovery; e2fsck replays it first, exactly as the guest kernel would at
// mount, and only a journal with nothing left to replay is removed.

import (
	"encoding/binary"
	"errors"
	"log"
	"os"
	"strconv"
	"time"
)

const rootfsJournalMB = 64

// ensureRootfsJournal gives an unmounted, clean ext4 image a 64 MB journal:
// it adds one to a journal-less image and replaces a smaller one. It never
// fails a boot: an image it cannot change boots as it is. It reports whether
// it wrote a journal, which is what tells the create path that the template it
// cloned from still lacks one (template_journal.go).
func ensureRootfsJournal(sandboxID, img string) bool {
	sb, err := readExt4Superblock(img)
	if err != nil || !sb.clean() {
		return false
	}
	size := "size=" + strconv.Itoa(rootfsJournalMB)
	t := time.Now()
	if sb.hasJournal() {
		jb, ok := sb.journalBytes()
		if !ok || jb >= rootfsJournalMB<<20 {
			return false
		}
		if sb.needsRecovery() {
			if out, err := guestFS(img, "e2fsck", "-E", "journal_only", "-p", img).combinedOutput(); err != nil {
				log.Printf("[host-agent] %s rootfs journal: replaying the %d MB one: %v: %s (booting with it)", sandboxID, jb>>20, err, lastLine(string(out)))
				return false
			}
			if sb, err = readExt4Superblock(img); err != nil || !sb.clean() || sb.needsRecovery() {
				log.Printf("[host-agent] %s rootfs journal: still needs recovery after the replay (booting with the %d MB one)", sandboxID, jb>>20)
				return false
			}
		}
		if out, err := guestFS(img, "tune2fs", "-O", "^has_journal", img).combinedOutput(); err != nil {
			log.Printf("[host-agent] %s rootfs journal: removing the %d MB one: %v: %s (booting with it)", sandboxID, jb>>20, err, lastLine(string(out)))
			return false
		}
		if out, err := guestFS(img, "tune2fs", "-O", "has_journal", "-J", size, img).combinedOutput(); err != nil {
			log.Printf("[host-agent] %s rootfs journal: tune2fs: %v: %s (booting without one)", sandboxID, err, lastLine(string(out)))
			return false
		}
		log.Printf("[host-agent] %s rootfs journal replaced (%d -> %d MB, %dms)", sandboxID, jb>>20, rootfsJournalMB, time.Since(t).Milliseconds())
		return true
	}
	if out, err := guestFS(img, "tune2fs", "-O", "has_journal", "-J", size, img).combinedOutput(); err != nil {
		log.Printf("[host-agent] %s rootfs journal: tune2fs: %v: %s (booting without one)", sandboxID, err, lastLine(string(out)))
		return false
	}
	log.Printf("[host-agent] %s rootfs journal added (%d MB, %dms)", sandboxID, rootfsJournalMB, time.Since(t).Milliseconds())
	return true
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

// needsRecovery: INCOMPAT_RECOVER, a journal that still holds transactions to
// replay. Removing such a journal would drop them.
func (sb ext4Superblock) needsRecovery() bool {
	return binary.LittleEndian.Uint32(sb[0x60:])&0x4 != 0
}

func (sb ext4Superblock) blockSize() int64 {
	l := binary.LittleEndian.Uint32(sb[0x18:])
	if l > 6 {
		return 0
	}
	return 1024 << l
}

// journalBytes reads the journal inode's size from its backup in the
// superblock (s_jnl_blocks[15..16] = i_size_high, i_size, valid when
// s_jnl_backup_type is EXT3_JNL_BACKUP_BLOCKS). false when there is none.
func (sb ext4Superblock) journalBytes() (int64, bool) {
	if !sb.hasJournal() || sb[0xFD] != 1 {
		return 0, false
	}
	hi := binary.LittleEndian.Uint32(sb[0x10C+15*4:])
	lo := binary.LittleEndian.Uint32(sb[0x10C+16*4:])
	n := int64(hi)<<32 | int64(lo)
	return n, n > 0
}
