package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func journalTestImage(t *testing.T, mkfsArgs ...string) string {
	t.Helper()
	for _, tool := range []string{"mkfs.ext4", "tune2fs", "debugfs", "e2fsck"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("%s not installed", tool)
		}
	}
	img := filepath.Join(t.TempDir(), "rootfs.ext4")
	args := append([]string{"-q", "-F"}, mkfsArgs...)
	if out, err := exec.Command("mkfs.ext4", append(args, img, "64M")...).CombinedOutput(); err != nil {
		t.Fatalf("mkfs: %v: %s", err, out)
	}
	return img
}

func superblockOf(t *testing.T, img string) ext4Superblock {
	t.Helper()
	sb, err := readExt4Superblock(img)
	if err != nil {
		t.Fatal(err)
	}
	return sb
}

// The template case: clean and journal-less. It boots with a journal, and the
// filesystem still checks clean.
func TestRootfsJournalIsAddedToACleanImage(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	if superblockOf(t, img).hasJournal() {
		t.Fatal("fixture already has a journal")
	}
	ensureRootfsJournal("sbx_test", img)
	if !superblockOf(t, img).hasJournal() {
		t.Fatal("no journal after ensureRootfsJournal")
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after adding the journal: %v: %s", err, out)
	}
}

// A filesystem left unclean may have bitmaps that call live blocks free; a
// journal allocated from them could take one, so it is left alone.
func TestRootfsJournalSkipsAnUncleanImage(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	if out, err := exec.Command("debugfs", "-w", "-R", "ssv state 0", img).CombinedOutput(); err != nil {
		t.Fatalf("debugfs: %v: %s", err, out)
	}
	ensureRootfsJournal("sbx_test", img)
	if superblockOf(t, img).hasJournal() {
		t.Fatal("journaled an unclean filesystem")
	}
}

func TestRootfsJournalLeavesOtherImagesAlone(t *testing.T) {
	img := journalTestImage(t) // mkfs default: already journaled
	before, _ := os.ReadFile(img)
	ensureRootfsJournal("sbx_test", img)
	if after, _ := os.ReadFile(img); string(after) != string(before) {
		t.Fatal("rewrote an image that already had a journal")
	}
	junk := filepath.Join(t.TempDir(), "junk")
	os.WriteFile(junk, make([]byte, 4096), 0o644)
	ensureRootfsJournal("sbx_test", junk) // not ext4: must not panic or write
	if b, _ := os.ReadFile(junk); len(b) != 4096 {
		t.Fatal("touched a non-ext4 file")
	}
}

// debugfsW runs one debugfs write request against img.
func debugfsW(t *testing.T, img, req string) string {
	t.Helper()
	out, err := exec.Command("debugfs", "-w", "-R", req, img).CombinedOutput()
	if err != nil {
		t.Fatalf("debugfs %q: %v: %s", req, err, out)
	}
	return string(out)
}

// firstBlock returns the physical block that holds logical block 0 of path.
func firstBlock(t *testing.T, img, path string) string {
	t.Helper()
	out, err := exec.Command("debugfs", "-R", "bmap "+path+" 0", img).Output()
	if err != nil {
		t.Fatalf("debugfs bmap %s: %v", path, err)
	}
	return strings.TrimSpace(string(out))
}

// A journal-less image with a file on it, in the state a reset leaves: the
// bitmaps call the file's inode and block free and the superblock is unclean.
func resetImage(t *testing.T) string {
	img := journalTestImage(t, "-O", "^has_journal")
	src := filepath.Join(t.TempDir(), "data")
	os.WriteFile(src, []byte(strings.Repeat("x", 8192)), 0o644)
	debugfsW(t, img, "write "+src+" data")
	debugfsW(t, img, "freeb "+firstBlock(t, img, "data"))
	debugfsW(t, img, "freei data")
	debugfsW(t, img, "ssv state 0")
	return img
}

// #1450: the stopped-sandbox case. Every stop kills the VM with its root
// mounted, so a journal-less root is always unclean at its next cold boot.
// Preen repairs the bitmaps, which makes it clean, so it then gets a journal.
func TestRootfsPreenRepairsAnUncleanImageThenItGetsAJournal(t *testing.T) {
	img := resetImage(t)
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err == nil {
		t.Fatalf("fixture is not damaged: %s", out)
	}
	preenRootfs("sbx_test", img)
	if !superblockOf(t, img).clean() {
		t.Fatal("still unclean after preenRootfs")
	}
	ensureRootfsJournal("sbx_test", img)
	if !superblockOf(t, img).hasJournal() {
		t.Fatal("no journal after preen + ensureRootfsJournal")
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after preen + journal: %v: %s", err, out)
	}
	if out, err := exec.Command("debugfs", "-R", "cat data", img).Output(); err != nil || len(out) != 8192 {
		t.Fatalf("file lost by the repair: err=%v len=%d", err, len(out))
	}
}

// Two files claiming one block: preen mode refuses to choose (exit 4). The
// image keeps its damage and its unclean state, gets no journal, and the
// boot goes ahead as before.
func TestRootfsPreenLeavesDamageItMayNotRepair(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	src := filepath.Join(t.TempDir(), "data")
	os.WriteFile(src, []byte(strings.Repeat("x", 8192)), 0o644)
	debugfsW(t, img, "write "+src+" a")
	debugfsW(t, img, "write "+src+" b")
	debugfsW(t, img, "sif b block[0] "+firstBlock(t, img, "a"))
	debugfsW(t, img, "ssv state 0")
	preenRootfs("sbx_test", img)
	if superblockOf(t, img).clean() {
		t.Fatal("preen marked a multiply-claimed filesystem clean")
	}
	ensureRootfsJournal("sbx_test", img)
	if superblockOf(t, img).hasJournal() {
		t.Fatal("journaled a filesystem preen could not repair")
	}
}

// The create hot path: a clean clone of a template is not checked at all.
func TestRootfsPreenLeavesACleanImageAlone(t *testing.T) {
	img := journalTestImage(t, "-O", "^has_journal")
	before, _ := os.ReadFile(img)
	preenRootfs("sbx_test", img)
	if after, _ := os.ReadFile(img); string(after) != string(before) {
		t.Fatal("preenRootfs wrote to a clean image")
	}
}
