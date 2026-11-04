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
// three retires, each of which removes the parent once (os.Remove takes it
// only while it is empty, as the retire does). A removal can fail one
// MkdirAll at most, so mkdirGeneration always gets there; plain MkdirAll
// loses some of the 10,000 races.
func TestGenerationDirSurvivesARetireRemovingItsParent(t *testing.T) {
	parent := filepath.Join(t.TempDir(), "mounts", "vm_race")
	const retires = 3
	for i := 0; i < 10000; i++ {
		dir := filepath.Join(parent, fmt.Sprintf("g%d", i))
		var wg sync.WaitGroup
		start := make(chan struct{})
		for r := 0; r < retires; r++ {
			wg.Add(1)
			go func() { defer wg.Done(); <-start; _ = os.Remove(parent) }()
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
