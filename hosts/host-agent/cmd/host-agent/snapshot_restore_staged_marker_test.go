package main

import (
	"os"
	"strings"
	"testing"
)

// The control plane replays a failed snapshot fetch only for a host that marks
// the completion snapshotRestoreStaged (apps/api/src/api/hosts.ts
// hostStagesSnapshotRestore). The marker has to sit on the failure branch of the
// staged start lifecycle, where a failed fetch provably never reached the live
// stop-snap directory, and nowhere else.
func TestFailedSnapshotStartMarksTheRestoreAsStaged(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	body := string(src)
	// Prefix: the handler calls runSnapshotStartLifecycleBy (the deadline-aware
	// form, start_deadline.go); the guard is about the staged lifecycle, not the name.
	lifecycle := strings.Index(body, "startLifecycle, err := runSnapshotStartLifecycle")
	if lifecycle < 0 {
		t.Fatal("the sandbox.start handler no longer runs the staged start lifecycle")
	}
	if n := strings.Count(body, `"snapshotRestoreStaged": true`); n != 1 {
		t.Fatalf("snapshotRestoreStaged is set %d times, want exactly once", n)
	}
	marker := strings.Index(body, `"snapshotRestoreStaged": true`)
	branch := body[lifecycle:marker]
	if marker < lifecycle || strings.Count(branch, "if err != nil {") != 1 || strings.Contains(branch, "AlreadyRunning") {
		t.Fatal("snapshotRestoreStaged must be set on the lifecycle's failure branch, before any success branch")
	}
}
