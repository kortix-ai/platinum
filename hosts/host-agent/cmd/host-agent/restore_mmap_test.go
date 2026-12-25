package main

import (
	"os"
	"path/filepath"
	"testing"
)

func restoreMmapJail(t *testing.T) (string, string) {
	t.Helper()
	jail := t.TempDir()
	snap := filepath.Join(jail, "snap")
	if err := os.Mkdir(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	return jail, snap
}

func withCHRestoreMmap(t *testing.T, can bool) {
	t.Helper()
	old := chHasRestoreMmap
	chHasRestoreMmap = func() bool { return can }
	t.Cleanup(func() { chHasRestoreMmap = old })
}

// On: the marker is left empty (1) or holding "populate"; off: an earlier session's marker is removed.
func TestRestoreMmapMarkerFollowsTheHostSetting(t *testing.T) {
	withCHRestoreMmap(t, true)
	for _, c := range []struct{ env, want string; exists bool }{
		{"1", "", true},
		{"populate", "populate\n", true},
		{"", "", false},
		{"0", "", false},
		{"junk", "", false},
	} {
		jail, snap := restoreMmapJail(t)
		if err := os.WriteFile(filepath.Join(snap, restoreMmapFile), []byte("stale"), 0o644); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PT_CH_RESTORE_MMAP", c.env)
		restoreMmapPrepare("sbx_t", jail, "snap", false)
		got, err := os.ReadFile(filepath.Join(snap, restoreMmapFile))
		if c.exists != (err == nil) {
			t.Fatalf("PT_CH_RESTORE_MMAP=%q: marker exists=%v, want %v", c.env, err == nil, c.exists)
		}
		if c.exists && string(got) != c.want {
			t.Fatalf("PT_CH_RESTORE_MMAP=%q: marker %q, want %q", c.env, got, c.want)
		}
	}
}

// A CH without 0017, or a restore that records the template's wake-up list, never gets the marker.
func TestRestoreMmapNeverForACHWithoutItOrARecordingRestore(t *testing.T) {
	t.Setenv("PT_CH_RESTORE_MMAP", "1")
	withCHRestoreMmap(t, false)
	jail, snap := restoreMmapJail(t)
	restoreMmapPrepare("sbx_t", jail, "snap", false)
	if _, err := os.Stat(filepath.Join(snap, restoreMmapFile)); err == nil {
		t.Fatal("marker left for a CH without 0017")
	}
	withCHRestoreMmap(t, true)
	restoreMmapPrepare("sbx_t", jail, "snap", true)
	if _, err := os.Stat(filepath.Join(snap, restoreMmapFile)); err == nil {
		t.Fatal("marker left for a recording restore")
	}
}

// The marker is never written through a symlink an earlier session (or a guest-owned path) left.
func TestRestoreMmapMarkerNeverFollowsASymlink(t *testing.T) {
	t.Setenv("PT_CH_RESTORE_MMAP", "1")
	withCHRestoreMmap(t, true)
	jail, snap := restoreMmapJail(t)
	outside := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(outside, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(snap, restoreMmapFile)); err != nil {
		t.Fatal(err)
	}
	restoreMmapPrepare("sbx_t", jail, "snap", false)
	if b, _ := os.ReadFile(outside); string(b) != "keep" {
		t.Fatalf("the symlink's target was written: %q", b)
	}
	if fi, err := os.Lstat(filepath.Join(snap, restoreMmapFile)); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("marker not a fresh regular file: %v %v", fi, err)
	}
}
