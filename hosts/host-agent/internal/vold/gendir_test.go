//go:build linux

package vold

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
)

// A generation's directory is made even while earlier generations' retires
// remove the mount's (empty) parent: the race behind CI 2026-11-04, "mkdir
// .../mounts/vm_rt/g3: no such file or directory". Each generation here races
// three retires, each removing the parent through removeMountParentIfEmpty as
// the retire, the reaper and Recover do. A retry loop over plain MkdirAll
// against bare removals lost this (CI 41918407815, generation 2234 of 10,000):
// a directory being removed is dead before its name goes, so the retries can
// all land inside one removal. mountParentMu orders the two, so none fails.
func TestGenerationDirSurvivesARetireRemovingItsParent(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "mounts", "vm_race")
	const retires = 3
	for i := 0; i < 10000; i++ {
		dir := filepath.Join(parent, fmt.Sprintf("g%d", i))
		var wg sync.WaitGroup
		start := make(chan struct{})
		for r := 0; r < retires; r++ {
			wg.Add(1)
			go func() { defer wg.Done(); <-start; removeMountParentIfEmpty(parent) }()
		}
		close(start)
		err := mkdirGeneration(dir)
		wg.Wait()
		if err != nil {
			t.Fatalf("generation %d: %v", i, err)
		}
		// Done with it: an empty parent is the next retires' to take.
		if err := os.Remove(dir); err != nil {
			t.Fatal(err)
		}
	}
}
