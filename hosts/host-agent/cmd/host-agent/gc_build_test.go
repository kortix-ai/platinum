package main

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

// TestReapBuildScratch proves the build-scratch reaper removes LEAKED (stale) scratch
// dirs — the ones a SIGKILLed build leaves behind, skipping the EXIT-trap rm — while
// never touching a FRESH dir that could be an in-flight build. This is the backstop
// that keeps the build disk from silently accumulating scratch (2026-07-07 outage).
func TestReapBuildScratch(t *testing.T) {
	dataRoot = t.TempDir()
	scratch := buildScratchDir()
	if err := os.MkdirAll(scratch, 0o755); err != nil {
		t.Fatal(err)
	}

	// A stale (leaked) scratch dir: mtime older than the grace window.
	stale := filepath.Join(scratch, "aec-ctx-leaked")
	if err := os.MkdirAll(filepath.Join(stale, "rfs"), 0o755); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-2 * buildScratchGrace)
	if err := os.Chtimes(stale, old, old); err != nil {
		t.Fatal(err)
	}

	// A fresh scratch dir: could be a live build — must be preserved.
	fresh := filepath.Join(scratch, "aec-ctx-live")
	if err := os.MkdirAll(fresh, 0o755); err != nil {
		t.Fatal(err)
	}

	reapBuildScratch()

	if _, err := os.Stat(stale); !os.IsNotExist(err) {
		t.Errorf("stale scratch dir should have been reaped, still present (err=%v)", err)
	}
	if _, err := os.Stat(fresh); err != nil {
		t.Errorf("fresh scratch dir must be preserved (a live build could own it), got err=%v", err)
	}
}

// TestReapBuildScratch_NoDir proves the reaper is a safe no-op when the scratch dir
// doesn't exist yet (fresh host, or before the first build).
func TestReapBuildScratch_NoDir(t *testing.T) {
	dataRoot = t.TempDir() // build-tmp/ does not exist under it
	reapBuildScratch()     // must not panic or error
}

// TestCheckBuildDiskHeadroom_NoPanic proves the headroom check runs cleanly against a
// real filesystem (the temp dir's) — we can't force a <10% condition portably here,
// but the code path must be crash-free (it's called every GC cycle).
func TestCheckBuildDiskHeadroom_NoPanic(t *testing.T) {
	dataRoot = t.TempDir()
	checkBuildDiskHeadroom()
}
