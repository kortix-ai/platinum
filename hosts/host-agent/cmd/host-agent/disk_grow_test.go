package main

import (
	"encoding/binary"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestGrowDiskFindsTheRootDiskFirst(t *testing.T) {
	info := []byte(`{"config":{"disks":[
		{"id":"_disk0","path":"/var/platinum/data/vms/sbx_A/rootfs.ext4"},
		{"id":"_disk1","path":"/var/platinum/data/templates/_kernel/kmod-6.8.0-88-generic-96ad1f88190c02c4.sqfs"}]}}`)
	id, path, err := parseCHRootDisk(info)
	if err != nil || id != "_disk0" || path != "/var/platinum/data/vms/sbx_A/rootfs.ext4" {
		t.Fatalf("parseCHRootDisk = %q %q %v", id, path, err)
	}
	for _, bad := range []string{`{}`, `{"config":{"disks":[]}}`, `{"config":{"disks":[{"id":"_disk0"}]}}`, `not json`} {
		if _, _, err := parseCHRootDisk([]byte(bad)); err == nil {
			t.Errorf("parseCHRootDisk(%s) accepted", bad)
		}
	}
}

func TestGrowDiskRefusalsThatNobodyCanActOnDoNotPage(t *testing.T) {
	for msg, quiet := range map[string]bool{
		growDiskUnsupported + "the guest agent predates grow_rootfs and the image has no resize2fs": true,
		"sandbox sbx_A not running on this host":                                                    true,
		"grow_disk: ch-remote resize-disk: exit status 1: Error":                                    false,
		"grow_disk: grow the guest filesystem: resize2fs exit 1":                                    false,
	} {
		if got := isSubjectGoneFailure("sandbox.grow_disk", msg); got != quiet {
			t.Errorf("isSubjectGoneFailure(grow_disk, %q) = %v, want %v", msg, got, quiet)
		}
	}
	if isSubjectGoneFailure("sandbox.exec", growDiskUnsupported+"x") {
		t.Error("the grow_disk refusal must not quiet other ops")
	}
}

// syntheticSuperblock is a 4 KiB-block, 64-bit ext4 superblock of blocks
// blocks with reservedGDT reserved GDT blocks and a journalMB journal.
func syntheticSuperblock(blocks uint64, reservedGDT uint16, journalMB uint32) ext4Superblock {
	sb := make(ext4Superblock, 1024)
	le := binary.LittleEndian
	le.PutUint32(sb[0x04:], uint32(blocks))
	le.PutUint32(sb[0x150:], uint32(blocks>>32))
	le.PutUint32(sb[0x18:], 2) // 1024 << 2
	le.PutUint32(sb[0x20:], 32768)
	le.PutUint16(sb[0x38:], 0xEF53)
	le.PutUint16(sb[0x3A:], 1)
	le.PutUint32(sb[0x60:], 0x80) // 64bit
	le.PutUint16(sb[0xFE:], 64)
	le.PutUint16(sb[0xCE:], reservedGDT)
	if journalMB > 0 {
		le.PutUint32(sb[0x5C:], 0x4)
		sb[0xFD] = 1
		le.PutUint32(sb[0x10C+16*4:], journalMB<<20)
	}
	return sb
}

// The prod Kortix rootfs of 2026-10-07: 40 GiB, 1022 reserved GDT blocks and
// the 16 MB journal #1449 added. Its guest asked jbd2 for 1028 credits out of
// 1018 and rolled the grow back; the host refuses it first.
func TestGrowDiskRefusesAJournalTooSmallForTheResize(t *testing.T) {
	kortix := syntheticSuperblock(10485760, 1022, 16)
	why := onlineGrowJournalBlocker(kortix, 60<<30)
	if !strings.Contains(why, "the journal allows 1018") || !strings.Contains(why, "16 MB journal") {
		t.Fatalf("40 -> 60 GiB with a 16 MB journal: %q", why)
	}
	for name, c := range map[string]struct {
		sb     ext4Superblock
		target int64
	}{
		"the same filesystem with a 64 MB journal":    {syntheticSuperblock(10485760, 1022, 64), 100 << 30},
		"few reserved GDT blocks (dev kmod-ubuntu)":   {syntheticSuperblock(5242880, 124, 16), 30 << 30},
		"no journal at all":                           {syntheticSuperblock(10485760, 1022, 0), 60 << 30},
		"already that big (a retry after the device)": {kortix, 40 << 30},
		"not an ext4 superblock the host can read":    {make(ext4Superblock, 1024), 60 << 30},
	} {
		if why := onlineGrowJournalBlocker(c.sb, c.target); why != "" {
			t.Errorf("%s: refused: %s", name, why)
		}
	}
}

// The same decision on a real filesystem made the way a template and a
// create make one: mkfs'd small and journal-less, grown offline, journaled.
func TestGrowDiskJournalCheckOnARealImage(t *testing.T) {
	for _, tool := range []string{"mkfs.ext4", "tune2fs", "resize2fs", "e2fsck", "truncate"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not installed", tool)
		}
	}
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	run := func(name string, args ...string) {
		t.Helper()
		if out, err := exec.Command(name, args...).CombinedOutput(); err != nil {
			t.Fatalf("%s %v: %v: %s", name, args, err, out)
		}
	}
	run("truncate", "-s", "8G", img) // mke2fs reserves GDT blocks for 1024x this: ~1023, like Kortix's 1022
	run("mkfs.ext4", "-q", "-F", "-b", "4096", "-O", "^has_journal", "-E", "lazy_itable_init=1,nodiscard", img)
	run("truncate", "-s", "40G", img)
	run("resize2fs", img)
	run("tune2fs", "-O", "has_journal", "-J", "size=16", img)
	sb, err := readExt4Superblock(img)
	if err != nil {
		t.Fatal(err)
	}
	if r := binary.LittleEndian.Uint16(sb[0xCE:]); r < 1000 {
		t.Skipf("this mke2fs reserved only %d GDT blocks", r)
	}
	if why := onlineGrowJournalBlocker(sb, 60<<30); why == "" {
		t.Fatal("a 16 MB journal with ~1024 reserved GDT blocks was allowed to grow online")
	}
	ensureRootfsJournal("sbx_test", img)
	if sb, _ = readExt4Superblock(img); onlineGrowJournalBlocker(sb, 60<<30) != "" {
		t.Fatal("still refused after the cold boot's journal")
	}
	run("e2fsck", "-fn", img)
}

// A root disk grows to exactly the size asked, never to its whole (bigger)
// device: resize2fs gets the size, in KiB.
func TestRootDiskResize2fsGetsTheSize(t *testing.T) {
	got := strings.Join(resize2fsTo(200<<30), " ")
	if got != "resize2fs /dev/vda 209715200K" {
		t.Fatalf("resize2fsTo(200 GiB) = %q", got)
	}
}

func TestExt4FSBytesReadsTheSuperblock(t *testing.T) {
	sb := syntheticSuperblock(80<<18, 1024, 64) // 80 GiB of 4 KiB blocks
	if got := ext4FSBytes(sb); got != 80<<30 {
		t.Fatalf("ext4FSBytes = %d, want %d", got, int64(80)<<30)
	}
}

// A root disk waiting for its next start is not a failure anyone is paged for.
func TestGrowDiskLaterDoesNotPage(t *testing.T) {
	if !isSubjectGoneFailure("sandbox.grow_disk", growDiskLater+"the root disk started on a 80 GB device; it grows to 200 GB at its next start") {
		t.Fatal("a grow that lands at the next start paged")
	}
}
