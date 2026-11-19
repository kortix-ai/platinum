package main

import (
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/l2iso"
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
// The invariant: the parent MUST be a LEAF CHILD one level under the slice
// (never the bare slice), so crun can hold processes there AND the build stays under
// pt-builds.slice's CPU/IO cap and the build egress guard. The slice is systemd's
// pt.slice/pt-builds.slice (l2iso.BuildSlice): the "pt-builds.slice/b-<n>" this used
// until 2026-10-29 was a top-level cgroup of crun's own, outside both.
//
// 2026-07-23: the leaf must ALSO be UNIQUE PER BUILD. A shared fixed leaf let two
// concurrent builds land in the same cgroup, so one build's crun teardown
// (cgroup-v2 cgroup.kill) SIGKILLed the OTHER build → `container exited on killed`
// (proven with bpftrace). The uniqueness assertion below fences that regression.
func cgroupParentOf(t *testing.T) string {
	t.Helper()
	parent := ""
	for _, a := range podmanCgroupParentArgs() {
		if strings.HasPrefix(a, "--cgroup-parent=") {
			parent = strings.TrimPrefix(a, "--cgroup-parent=")
		}
	}
	return parent
}

func TestBuildCgroupParentIsLeafChild(t *testing.T) {
	orig := useBuildSliceV.Load()
	defer func() { useBuildSliceV.Store(orig) }()

	useBuildSliceV.Store(true)
	parent := cgroupParentOf(t)
	if parent == "" {
		t.Fatal("expected a --cgroup-parent= arg when useBuildSlice is true")
	}
	if parent == l2iso.BuildSlice {
		t.Fatalf("REGRESSION: cgroup-parent is the BARE slice %q — crun EBUSY on the non-leaf slice breaks all builds", parent)
	}
	if !strings.HasPrefix(parent, l2iso.BuildSlice+"/") {
		t.Fatalf("cgroup-parent %q must be a leaf CHILD under %s so the CPU/IO cap and the egress guard apply", parent, l2iso.BuildSlice)
	}
	leaf := strings.TrimPrefix(parent, l2iso.BuildSlice+"/")
	if leaf == "" || strings.Contains(leaf, "/") {
		t.Fatalf("cgroup-parent %q must be exactly ONE leaf level below the slice, got leaf %q", parent, leaf)
	}

	// UNIQUENESS: every call must yield a DISTINCT leaf, else concurrent builds share
	// a cgroup and cross-kill on teardown. Hammer it to catch same-nanosecond collisions.
	seen := map[string]bool{parent: true}
	for i := 0; i < 1000; i++ {
		p := cgroupParentOf(t)
		if seen[p] {
			t.Fatalf("REGRESSION: cgroup-parent %q repeated — a shared leaf lets concurrent builds cross-kill (container exited on killed)", p)
		}
		seen[p] = true
	}

	// dev fallback: slice not loaded => no cgroup args at all (unchanged behaviour).
	useBuildSliceV.Store(false)
	if got := podmanCgroupParentArgs(); got != nil {
		t.Fatalf("with useBuildSlice=false expected nil cgroup args, got %v", got)
	}
}
