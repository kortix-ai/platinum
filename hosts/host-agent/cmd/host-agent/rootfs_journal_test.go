package main

import (
	"os"
	"os/exec"
	"path/filepath"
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
