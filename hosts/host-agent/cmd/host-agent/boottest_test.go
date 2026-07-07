package main

import (
	"strings"
	"testing"
)

// The boot-test gate's runtime path (bootTestTemplate → startVM) needs a live
// host (KVM, TAP, CH) and is proven by the in-prod adversarial verification, not
// a unit test. These tests lock the pure invariants that a regression could
// silently break: the CID range must stay clear of the CP's low random range,
// the kernel path must match every spawn's canonical path, and the retry count
// must stay > 1 so a single transient-contention starvation can't false-fail a
// healthy build.

func TestBootTestCidRange(t *testing.T) {
	// Must be >= 0x40000000 so it never collides with the low CIDs the control
	// plane hands out to real sandboxes (Math.random over a much smaller range).
	for i := 0; i < 10000; i++ {
		cid := allocBootTestCid()
		if cid < 0x40000000 {
			t.Fatalf("boot-test CID %#x below the reserved floor 0x40000000 — could collide with a real sandbox CID", cid)
		}
	}
}

func TestCanonicalKernelPathMatchesSpawnPath(t *testing.T) {
	// The build command payload carries no kernelPath, so the boot test resolves
	// the kernel itself. It MUST resolve to the same file every real spawn uses
	// (main.go self-test + startVM: <dataRoot>/templates/_kernel/vmlinux), or the
	// boot test would validate against a different kernel than production runs.
	got := canonicalKernelPath()
	if !strings.HasSuffix(got, "/templates/_kernel/vmlinux") {
		t.Fatalf("canonicalKernelPath = %q; must end in /templates/_kernel/vmlinux (the path every spawn uses)", got)
	}
	if !strings.HasPrefix(got, dataRoot) {
		t.Fatalf("canonicalKernelPath = %q; must be under dataRoot %q", got, dataRoot)
	}
}

func TestBootTestRetriesMoreThanOnce(t *testing.T) {
	// The whole point of retrying is that a healthy template momentarily starved
	// by a build storm / backup zstd must not be false-failed and quarantined.
	// One attempt would reintroduce exactly the transient-contention flakiness
	// the gate is meant to be robust against. A truly broken rootfs still fails
	// all attempts, so >1 costs nothing on the failure path.
	if bootTestAttempts < 2 {
		t.Fatalf("bootTestAttempts = %d; must be >= 2 so a single transient-contention miss can't quarantine a healthy template", bootTestAttempts)
	}
}
