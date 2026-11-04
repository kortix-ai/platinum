//go:build linux

package vold

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

// A generation's directory is made even when an earlier generation's retire
// removes the mount's (empty) parent between MkdirAll making the parent and
// making g<N> (CI 2026-11-04: "mkdir .../mounts/vm_rt/g3: no such file or
// directory"). The race itself is timing-dependent; here MkdirAll fails the
// way it does when it loses it, so the retry is checked deterministically.
func withMkdirAll(t *testing.T, f func(string, os.FileMode) error) {
	t.Helper()
	old := mkdirAllGen
	mkdirAllGen = f
	t.Cleanup(func() { mkdirAllGen = old })
}

func TestGenerationDirSurvivesARetireRemovingItsParent(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "mounts", "vm_race", "g3")
	calls := 0
	// Three retires land in the window, one after another; then MkdirAll wins.
	withMkdirAll(t, func(p string, m os.FileMode) error {
		calls++
		if calls <= 3 {
			return &fs.PathError{Op: "mkdir", Path: p, Err: syscall.ENOENT}
		}
		return os.MkdirAll(p, m)
	})
	if err := mkdirGeneration(dir); err != nil {
		t.Fatalf("mkdirGeneration: %v", err)
	}
	if calls != 4 {
		t.Fatalf("%d MkdirAll calls, want 4", calls)
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		t.Fatalf("the generation's directory is not there: %v", err)
	}
}

// A parent that keeps vanishing is still an error after a bound, not a spin.
func TestGenerationDirGivesUpOnAParentThatKeepsVanishing(t *testing.T) {
	calls := 0
	withMkdirAll(t, func(p string, _ os.FileMode) error {
		calls++
		return &fs.PathError{Op: "mkdir", Path: p, Err: syscall.ENOENT}
	})
	err := mkdirGeneration(filepath.Join(t.TempDir(), "g1"))
	if !errors.Is(err, fs.ErrNotExist) || calls != 50 {
		t.Fatalf("err = %v after %d calls; want ENOENT after 50", err, calls)
	}
}

// Any other failure is returned at once: only a vanished parent is retried.
func TestGenerationDirReturnsOtherErrorsAtOnce(t *testing.T) {
	calls := 0
	withMkdirAll(t, func(p string, _ os.FileMode) error {
		calls++
		return &fs.PathError{Op: "mkdir", Path: p, Err: syscall.EACCES}
	})
	err := mkdirGeneration(filepath.Join(t.TempDir(), "g1"))
	if !errors.Is(err, syscall.EACCES) || calls != 1 {
		t.Fatalf("err = %v after %d calls; want EACCES after 1", err, calls)
	}
}
