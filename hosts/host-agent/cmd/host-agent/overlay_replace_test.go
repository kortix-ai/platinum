package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A create over a stopped sandbox's jail must clone into a NEW file: cp onto the
// old one keeps its owner (the per-VM CH user), and the capability-less guestfs
// jail then cannot open it to grow it (prod 2026-11-15, platinum-demo).
func TestClearStaleOverlayReplacesTheOldFile(t *testing.T) {
	dir := t.TempDir()
	p := filepath.Join(dir, "rootfs.ext4")
	if err := os.WriteFile(p, []byte("old disk"), 0o644); err != nil {
		t.Fatal(err)
	}
	// A second name for the old inode, so the filesystem cannot reuse its
	// number for the new file and make the comparison below meaningless.
	keep := filepath.Join(dir, "old-inode")
	if err := os.Link(p, keep); err != nil {
		t.Fatal(err)
	}
	before, _ := os.Stat(keep)
	if err := clearStaleOverlay(p); err != nil {
		t.Fatalf("clearStaleOverlay: %v", err)
	}
	if _, err := os.Lstat(p); !os.IsNotExist(err) {
		t.Fatalf("the old overlay is still there: %v", err)
	}
	// What the clone does next: a new file, not the old inode (and so not its owner).
	if err := os.WriteFile(p, []byte("fresh clone"), 0o644); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(p)
	if os.SameFile(before, after) {
		t.Fatal("the clone landed in the old inode: its owner would carry over")
	}
	if b, _ := os.ReadFile(keep); string(b) != "old disk" {
		t.Fatalf("the old inode was written through: %q", b)
	}
}

func TestClearStaleOverlayWithNothingThereIsANoOp(t *testing.T) {
	if err := clearStaleOverlay(filepath.Join(t.TempDir(), "rootfs.ext4")); err != nil {
		t.Fatalf("a missing overlay is the normal create: %v", err)
	}
}

func TestClearStaleOverlayRefusesWhatItDidNotCreate(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "elsewhere")
	if err := os.WriteFile(target, []byte("not ours"), 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "rootfs.ext4")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := clearStaleOverlay(link); err == nil {
		t.Fatal("a symlink at the overlay path was removed instead of refused")
	}
	sub := filepath.Join(dir, "d", "rootfs.ext4")
	if err := os.MkdirAll(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := clearStaleOverlay(sub); err == nil {
		t.Fatal("a directory at the overlay path was removed instead of refused")
	}
	if b, _ := os.ReadFile(target); string(b) != "not ours" {
		t.Fatal("the symlink's target was touched")
	}
}

// The order is the fix: the stale overlay goes BEFORE the clone writes it.
func TestStartVMClearsTheStaleOverlayBeforeTheClone(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	start := strings.Index(s, "func startVMAt(")
	if start < 0 {
		t.Fatal("startVMAt not found")
	}
	body := s[start:]
	clear := strings.Index(body, "clearStaleOverlay(overlayPath)")
	clone := strings.Index(body, `runReflink("spawn "+sandboxID`)
	if clear < 0 || clone < 0 || clear > clone {
		t.Fatalf("startVMAt must clear the stale overlay before its clone (clear at %d, clone at %d)", clear, clone)
	}
}
