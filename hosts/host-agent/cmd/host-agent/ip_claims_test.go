package main

// Guest-IP reservation leaks and the sibling-claim policy.
//
// PROD, 2026-10 (24 h, five hosts): ~19,100 sandbox.start commands, ~1,566 of
// them failed with "guest IP <ip> is already reserved on this host (live
// hypervisor or in-flight allocation)" — about 8% of all starts. One address
// (10.42.2.1) had been used by ~20 sandboxes on a single host over time, none of
// them running, yet the host refused the next sibling that carried it.
//
// Four defects, each pinned below with synthetic sandboxes and addresses:
//
//  1. reclaimGuestIP wiped every sibling's claim when one sibling took the
//     address, so once that sibling stopped or was deleted allocIP re-issued the
//     address to a new box while the siblings' stop-snaps still carried it.
//  2. After a sibling stopped, the hold named only that sibling, so every other
//     sibling was refused with the "no tracked owner" wording although nothing
//     ran on the address.
//  3. A box that stopped on a different address than its last stop-meta named
//     kept the old hold until it was deleted.
//  4. The refusal came after the lifecycle lock and the S3 snapshot fetch.

import (
	"os"
	"path/filepath"
	"testing"
)

const claimAddr = "10.42.9.9"

var claimIdx = (9 << 8) | 9

func allocFrom(t *testing.T, idx int) int {
	t.Helper()
	ipMu.Lock()
	nextIPNum = idx
	ipMu.Unlock()
	n, _, _, err := allocIP()
	if err != nil {
		t.Fatalf("allocIP: %v", err)
	}
	return n
}

// Defect 1.
func TestAllocIPNeverHandsOutAnAddressASiblingStillCarries(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	holdStoppedIP("sbx_test_a", claimIdx)
	holdStoppedIP("sbx_test_b", claimIdx)

	// a resumes and later goes away: a stop is a hold again, a delete is a release.
	if _, err := reclaimGuestIP("sbx_test_a", claimAddr); err != nil {
		t.Fatalf("a must take its own address: %v", err)
	}
	releaseIP(claimIdx)
	releaseStoppedIPHold("sbx_test_a")

	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatalf("allocIP re-issued %s while sbx_test_b's stop-snap still carries it", claimAddr)
	}

	// The claim ends with the jail: once b is gone the address is plain pool again.
	releaseStoppedIPHold("sbx_test_b")
	if got := allocFrom(t, claimIdx); got != claimIdx {
		t.Fatalf("address stayed pinned after its last claimant left: got idx %d", got)
	}
}

// Defect 2: the prod symptom.
func TestSiblingMayTakeAnAddressOnlyAStoppedBoxHolds(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	holdStoppedIP("sbx_test_a", claimIdx)
	holdStoppedIP("sbx_test_b", claimIdx)

	if _, err := reclaimGuestIP("sbx_test_a", claimAddr); err != nil {
		t.Fatalf("a: %v", err)
	}
	holdStoppedIP("sbx_test_a", claimIdx) // a stopped again; the hold names only a

	idx, err := reclaimGuestIP("sbx_test_b", claimAddr)
	if err != nil {
		t.Fatalf("b was refused an address only a STOPPED sibling holds: %v", err)
	}
	if idx != claimIdx {
		t.Fatalf("idx = %d, want %d", idx, claimIdx)
	}
	// And a, stopped, is now the one that must be refused while b runs.
	trackFakeVM("sbx_test_b", claimAddr)
	if _, err := reclaimGuestIP("sbx_test_a", claimAddr); err == nil {
		t.Fatal("a took the address from running sibling b: duplicate guest IP")
	}
}

// A sandbox that never carried the address is still refused over a stopped hold.
func TestStrangerIsRefusedAnAddressAStoppedBoxHolds(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	holdStoppedIP("sbx_test_a", claimIdx)
	if _, err := reclaimGuestIP("sbx_test_stranger", claimAddr); err == nil {
		t.Fatal("a box whose stop-snap does not carry the address took it")
	}
}

// Defect 3.
func TestStoppingOnAnotherAddressFreesTheOldHold(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	const other = (9 << 8) | 10
	holdStoppedIP("sbx_test_a", claimIdx)
	holdStoppedIP("sbx_test_a", other) // cold-booted on a fresh address, then stopped

	if ipReserved(claimIdx) {
		t.Fatalf("%s stayed reserved for a box whose stop-meta no longer names it", claimAddr)
	}
	if !ipReserved(other) {
		t.Fatal("the new address is not held")
	}
	// A sibling still claiming the old address keeps it out of the pool.
	holdStoppedIP("sbx_test_b", claimIdx)
	holdStoppedIP("sbx_test_c", claimIdx)
	holdStoppedIP("sbx_test_b", other)
	if !ipReserved(claimIdx) {
		t.Fatal("moving one claimant freed an address another claimant holds")
	}
}

// Defect 4, the verdict half: it answers like the real claim and takes nothing.
func TestPrecheckAnswersLikeTheClaimAndTakesNothing(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	if err := precheckResumeIP("sbx_test_a", claimAddr); err != nil {
		t.Fatalf("free address refused: %v", err)
	}
	if ipReserved(claimIdx) {
		t.Fatal("precheck reserved the address")
	}
	ipMu.Lock()
	usedIPs[claimIdx] = true // a live hypervisor or an in-flight create
	ipMu.Unlock()
	if err := precheckResumeIP("sbx_test_a", claimAddr); err == nil {
		t.Fatal("precheck allowed an address a live occupant holds")
	}
	if _, err := reclaimGuestIP("sbx_test_a", claimAddr); err == nil {
		t.Fatal("claim and precheck disagree")
	}
}

// Defect 4, the handler half: which address the early refusal asks about.
func TestStartPrecheckPicksTheRightAddress(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	prev := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() { dataRoot = prev })
	ipMu.Lock()
	usedIPs[claimIdx] = true
	ipMu.Unlock()
	refs := &SnapRefs{MemManifestKey: "mem"}

	// No local snapshot: the control plane's recorded address decides.
	if err := startResumeIPPrecheck("sbx_test_a", claimAddr, refs); err == nil {
		t.Fatal("hint on an occupied address was not refused before the S3 fetch")
	}
	if err := startResumeIPPrecheck("sbx_test_a", "", refs); err != nil {
		t.Fatalf("no hint must defer to the real claim: %v", err)
	}
	if err := startResumeIPPrecheck("sbx_test_a", claimAddr, nil); err != nil {
		t.Fatalf("no memory image in S3 means a cold boot, never a refusal: %v", err)
	}

	// A local stop-meta wins over the hint, and a disk-only one is never refused.
	snap := filepath.Join(dataRoot, "vms", "sbx_test_a", "stop-snap")
	if err := os.MkdirAll(snap, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(body string) {
		if err := os.WriteFile(filepath.Join(snap, "stop-meta.json"), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(`{"ip":"10.42.9.50"}`)
	if err := startResumeIPPrecheck("sbx_test_a", claimAddr, refs); err != nil {
		t.Fatalf("local meta names a free address: %v", err)
	}
	write(`{"ip":"` + claimAddr + `"}`)
	if err := startResumeIPPrecheck("sbx_test_a", "", nil); err == nil {
		t.Fatal("local meta on an occupied address was not refused")
	}
	write(`{"ip":"` + claimAddr + `","disk_only":true}`)
	if err := startResumeIPPrecheck("sbx_test_a", "", nil); err != nil {
		t.Fatalf("a disk-only box takes a fresh address instead of failing: %v", err)
	}
}

// The cursor must not restart at the bottom of the window on every agent start.
func TestIPCursorStartsAtARandomPointInTheWindow(t *testing.T) {
	withCleanIPPool(t)
	seen := map[int]bool{}
	for i := 0; i < 200; i++ {
		seedIPCursor()
		ipMu.Lock()
		n := nextIPNum
		ipMu.Unlock()
		if n < ipSliceMin || n > ipSliceMax {
			t.Fatalf("cursor %d outside [%d,%d]", n, ipSliceMin, ipSliceMax)
		}
		seen[n] = true
	}
	if len(seen) < 100 {
		t.Fatalf("only %d distinct starts in 200 seeds: the cursor is not spread", len(seen))
	}
}
