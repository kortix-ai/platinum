package main

import (
	"strings"
	"testing"
)

// TestBuildCgroupParentIsLeafChild fences the 2026-07-22 root cause that was breaking
// ~100% of template builds on prod: the builder placed build containers DIRECTLY in
// the systemd-managed pt-builds.slice via `--cgroup-parent=pt-builds.slice`. Because
// that slice carries resource controls (CPUWeight/CPUQuota/IOWeight), systemd enables
// controllers in its cgroup.subtree_control (observed "cpu io memory"), making it a
// NON-LEAF cgroup. cgroup v2's "no internal processes" rule then forbids placing any
// process in it, so crun's write to /sys/fs/cgroup/pt-builds.slice/cgroup.procs returns
// EBUSY ("Device or resource busy") and the build dies — as `exit status 1` at
// container creation or `container exited on killed` mid-build.
//
// The invariant: the parent MUST be a LEAF CHILD one level under pt-builds.slice
// (never the bare slice), so crun can hold processes there AND the build stays under
// pt-builds.slice's CPU/IO cap (verified live: build proc host cgroup =
// 0::/pt-builds.slice/build).
func TestBuildCgroupParentIsLeafChild(t *testing.T) {
	orig := useBuildSlice
	defer func() { useBuildSlice = orig }()

	useBuildSlice = true
	parent := ""
	for _, a := range podmanCgroupParentArgs() {
		if strings.HasPrefix(a, "--cgroup-parent=") {
			parent = strings.TrimPrefix(a, "--cgroup-parent=")
		}
	}
	if parent == "" {
		t.Fatal("expected a --cgroup-parent= arg when useBuildSlice is true")
	}
	if parent == "pt-builds.slice" {
		t.Fatalf("REGRESSION: cgroup-parent is the BARE slice %q — crun EBUSY on the non-leaf slice breaks all builds", parent)
	}
	if !strings.HasPrefix(parent, "pt-builds.slice/") {
		t.Fatalf("cgroup-parent %q must be a leaf CHILD under pt-builds.slice so the CPU/IO cap is preserved", parent)
	}
	leaf := strings.TrimPrefix(parent, "pt-builds.slice/")
	if leaf == "" || strings.Contains(leaf, "/") {
		t.Fatalf("cgroup-parent %q must be exactly ONE leaf level below the slice, got leaf %q", parent, leaf)
	}

	// dev fallback: slice not loaded => no cgroup args at all (unchanged behaviour).
	useBuildSlice = false
	if got := podmanCgroupParentArgs(); got != nil {
		t.Fatalf("with useBuildSlice=false expected nil cgroup args, got %v", got)
	}
}
