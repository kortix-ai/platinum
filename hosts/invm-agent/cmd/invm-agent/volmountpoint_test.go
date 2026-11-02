package main

import (
	"os"
	"path/filepath"
	"testing"
)

// A mount that fails after its mount point was made leaves nothing at the
// path: an empty directory there reads as an empty volume, and writes into
// it land on the root disk (host-agent volOptional boots on without the
// mount).
func TestVolMkdirMountPointUndoRemovesOnlyWhatItMade(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "drives"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "drives", "company", "media")
	undo, err := volMkdirMountPoint(target)
	if err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if st, err := os.Stat(target); err != nil || !st.IsDir() {
		t.Fatalf("mount point not made: %v", err)
	}
	undo()
	if _, err := os.Lstat(filepath.Join(root, "drives", "company")); !os.IsNotExist(err) {
		t.Fatalf("the parents it made are still there (err %v)", err)
	}
	// The directory that was there before is the template's: it stays.
	if _, err := os.Stat(filepath.Join(root, "drives")); err != nil {
		t.Fatalf("a directory that existed before was removed: %v", err)
	}
}

func TestVolMkdirMountPointUndoKeepsAnExistingMountPoint(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "data")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}
	undo, err := volMkdirMountPoint(target)
	if err != nil {
		t.Fatal(err)
	}
	undo()
	if _, err := os.Stat(target); err != nil {
		t.Fatalf("a mount point that existed before was removed: %v", err)
	}
}

func TestVolMkdirMountPointUndoNeverRemovesWhatSomeoneFilled(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "a", "b")
	undo, err := volMkdirMountPoint(target)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "keep"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	undo()
	if _, err := os.Stat(filepath.Join(target, "keep")); err != nil {
		t.Fatalf("undo removed a directory that is no longer empty: %v", err)
	}
}
