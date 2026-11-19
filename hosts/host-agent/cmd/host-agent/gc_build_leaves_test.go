package main

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
)

// A killed build leaves its empty b-<n>/r-<n> leaf in the build slice. The GC
// removes exactly those, once old by the time in their name; never a young leaf
// (a build that is starting), one that still holds something (rmdir refuses),
// systemd's scopes, the rootless shared leaf or anything else.
func TestReapBuildLeavesRemovesOnlyOldEmptyBuildLeaves(t *testing.T) {
	old := buildCgroupRoot
	buildCgroupRoot = t.TempDir()
	t.Cleanup(func() { buildCgroupRoot = old })
	slice := filepath.Join(buildCgroupRoot, l2iso.BuildSlice)
	now := time.Unix(1_800_000_000, 0)
	aged := now.Add(-3 * buildWallCeiling).UnixNano()
	young := now.Add(-time.Minute).UnixNano()
	dirs := map[string]bool{ // name -> want removed
		fmt.Sprintf("b-%d-1", aged):  true,
		fmt.Sprintf("r-%d-7", aged):  true,
		fmt.Sprintf("b-%d-2", young): false, // a build starting now
		fmt.Sprintf("b-%d-3", aged):  false, // holds something
		"rootless":                   false, // pt-builder-podman.sh's shared leaf
		"pt-build-1793304545.scope":  false, // systemd's
		"b-notanumber-1":             false,
		fmt.Sprintf("x-%d-1", aged):  false,
	}
	for name := range dirs {
		if err := os.MkdirAll(filepath.Join(slice, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(slice, fmt.Sprintf("b-%d-3", aged), "cgroup.procs"), []byte("4242\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	// The pre-2026-10-29 top-level cgroup: its leaked leaves go too, and a
	// foreign test cgroup there stays.
	legacy := filepath.Join(buildCgroupRoot, legacyBuildCgroup)
	for _, name := range []string{fmt.Sprintf("b-%d-9", aged), "lbtest"} {
		if err := os.MkdirAll(filepath.Join(legacy, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if n := reapBuildLeaves(now); n != 3 {
		t.Fatalf("removed %d leaves, want 3", n)
	}
	if _, err := os.Stat(filepath.Join(legacy, fmt.Sprintf("b-%d-9", aged))); !os.IsNotExist(err) {
		t.Fatalf("legacy leaked leaf kept: %v", err)
	}
	if _, err := os.Stat(filepath.Join(legacy, "lbtest")); err != nil {
		t.Fatalf("a foreign cgroup in the legacy dir was removed: %v", err)
	}
	var left []string
	entries, _ := os.ReadDir(slice)
	for _, e := range entries {
		left = append(left, e.Name())
	}
	sort.Strings(left)
	for name, removed := range dirs {
		_, err := os.Stat(filepath.Join(slice, name))
		if gone := os.IsNotExist(err); gone != removed {
			t.Errorf("%s: removed=%v, want %v (left: %v)", name, gone, removed, left)
		}
	}
	// No slice cgroup (a host without the slice): nothing to do.
	buildCgroupRoot = t.TempDir()
	if n := reapBuildLeaves(now); n != 0 {
		t.Fatalf("removed %d with no slice", n)
	}
}
