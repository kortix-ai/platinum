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
	args := append([]string{"-q", "-F", "-b", "4096"}, mkfsArgs...)
	if out, err := exec.Command("mkfs.ext4", append(args, img, "256M")...).CombinedOutput(); err != nil {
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
	if jb, ok := superblockOf(t, img).journalBytes(); !ok || jb != rootfsJournalMB<<20 {
		t.Fatalf("journal after ensureRootfsJournal: %d bytes, ok=%v", jb, ok)
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after adding the journal: %v: %s", err, out)
	}
}

// What #1449 gave every sandbox: a 16 MB journal, too small for a live grow.
// A cold boot replaces it, and the filesystem still checks clean.
func TestRootfsJournalReplacesASmallOne(t *testing.T) {
	img := journalTestImage(t, "-J", "size=16")
	if jb, _ := superblockOf(t, img).journalBytes(); jb != 16<<20 {
		t.Fatalf("fixture journal is %d bytes", jb)
	}
	ensureRootfsJournal("sbx_test", img)
	if jb, ok := superblockOf(t, img).journalBytes(); !ok || jb != rootfsJournalMB<<20 {
		t.Fatalf("journal after ensureRootfsJournal: %d bytes, ok=%v", jb, ok)
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after replacing the journal: %v: %s", err, out)
	}
}

// A stopped sandbox's filesystem was frozen, never unmounted, so its journal
// is flagged for recovery. It is replayed, then replaced.
func TestRootfsJournalReplaysBeforeReplacing(t *testing.T) {
	img := journalTestImage(t, "-J", "size=16")
	if out, err := exec.Command("debugfs", "-w", "-R", "feature needs_recovery", img).CombinedOutput(); err != nil {
		t.Fatalf("debugfs: %v: %s", err, out)
	}
	if !superblockOf(t, img).needsRecovery() {
		t.Fatal("fixture does not need recovery")
	}
	ensureRootfsJournal("sbx_test", img)
	sb := superblockOf(t, img)
	if jb, _ := sb.journalBytes(); jb != rootfsJournalMB<<20 || sb.needsRecovery() {
		t.Fatalf("after ensureRootfsJournal: journal %d bytes, needs recovery %v", jb, sb.needsRecovery())
	}
	if out, err := exec.Command("e2fsck", "-fn", img).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck after replaying and replacing the journal: %v: %s", err, out)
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
	img := journalTestImage(t, "-J", "size=64") // already journaled, big enough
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
