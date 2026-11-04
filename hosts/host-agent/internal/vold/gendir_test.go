//go:build linux

package vold

import (
	"fmt"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
)

// A generation's directory is made even while an earlier generation's retire
// keeps removing the mount's (empty) parent: the race behind CI 2026-11-04,
// "mkdir .../mounts/vm_rt/g3: no such file or directory". Plain MkdirAll loses
// it within a few hundred tries; mkdirGeneration never does.
func TestGenerationDirSurvivesARetireRemovingItsParent(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "mounts", "vm_race")
	var stop atomic.Bool
	done := make(chan struct{})
	go func() {
		defer close(done)
		for !stop.Load() {
			_ = os.Remove(parent) // only if empty, as the retire does
		}
	}()
	defer func() { stop.Store(true); <-done }()
	for i := 0; i < 2000; i++ {
		dir := filepath.Join(parent, fmt.Sprintf("g%d", i))
		if err := mkdirGeneration(dir); err != nil {
			t.Fatalf("generation %d: %v", i, err)
		}
		// The new generation is done with it; an empty parent is the retire's to take again.
		if err := os.Remove(dir); err != nil {
			t.Fatal(err)
		}
	}
}
