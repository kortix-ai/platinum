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

// TestReapBuildScratchSweepsStaleBuildWorkDirs: a Dockerfile, context or git
// build's work dir is made in rootlessWorkRoot or TMPDIR (buildWorkDir), not
// under buildScratchDir, and a build killed with the agent leaves it there
// (prod 2026-11-16: 32 dirs, 5.3 GB on the root disks of 4 EU hosts). The
// reaper removes a stale one of those names in either root and leaves a fresh
// one (a live build), a stale dir with any other name (another program's), a
// symlink with the name, and the symlink's target.
func TestReapBuildScratchSweepsStaleBuildWorkDirs(t *testing.T) {
	dataRoot = t.TempDir()
	saved := rootlessWorkRoot
	t.Cleanup(func() { rootlessWorkRoot = saved })
	rootlessWorkRoot = t.TempDir()
	tmpdir := t.TempDir()
	t.Setenv("TMPDIR", tmpdir)

	old := time.Now().Add(-2 * buildScratchGrace)
	mk := func(root, name string, stale bool) string {
		p := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Join(p, "ctx"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(p, "context.tar.gz"), []byte("x"), 0o644); err != nil {
			t.Fatal(err)
		}
		if stale {
			if err := os.Chtimes(p, old, old); err != nil {
				t.Fatal(err)
			}
		}
		return p
	}
	gone := []string{
		mk(rootlessWorkRoot, "aec-ctx-602126766", true),
		mk(rootlessWorkRoot, "aec-git-1", true),
		mk(tmpdir, "aec-build-2", true),
		mk(tmpdir, "aec-ctx-3", true),
	}
	target := mk(t.TempDir(), "keep-me", true)
	link := filepath.Join(rootlessWorkRoot, "aec-ctx-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	kept := []string{
		mk(rootlessWorkRoot, "aec-ctx-live", false),
		mk(tmpdir, "aec-git-live", false),
		mk(rootlessWorkRoot, "systemd-private-x", true),
		mk(tmpdir, "other-stale", true),
		link,
		target,
	}

	reapBuildScratch()

	for _, p := range gone {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Errorf("stale build work dir %s should have been reaped (err=%v)", p, err)
		}
	}
	for _, p := range kept {
		if _, err := os.Lstat(p); err != nil {
			t.Errorf("%s must be left: %v", p, err)
		}
	}
	if _, err := os.Stat(filepath.Join(target, "context.tar.gz")); err != nil {
		t.Errorf("the symlink's target was walked into: %v", err)
	}
}
