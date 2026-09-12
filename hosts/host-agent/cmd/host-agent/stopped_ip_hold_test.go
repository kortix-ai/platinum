package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// THE GAP THE STARTUP RESERVATION LEFT OPEN.
//
// reserveIPsFromStoppedSnaps builds the stopped-IP reservation exactly ONCE, at
// host-agent STARTUP, and reclaimGuestIP destroys it the first time the box
// resumes. Nothing ever rebuilt it on the next stop. So after a single
// stop→start→stop a sandbox's address had no protection at all, and allocIP's
// monotonic cursor handed it to the next sandbox.create minutes later — which is
// the 2026-08-07 failure the startup pass was added to prevent, re-armed by the
// first successful resume.
//
// What the user sees when it lands: the host correctly refuses to
// double-allocate, the CP falls back to restore_from_backup, and the box comes
// back COLD — the guest RAM in stop-snap is silently discarded. Prod, 14 days to
// 2026-08-13: 64 start_replace_needed events.
//
// These tests drive settleStoppedIP / holdStoppedIP / releaseStoppedIPHold
// directly rather than teardownVM, because teardownVM's other steps (SIGKILL a
// hypervisor, delete a TAP) are not the behaviour under test and cannot run in a
// container. teardownVM's use of them is pinned by the source guard at the end.

// stopWithSnapshot is what a real stop leaves behind: a stop-meta naming the
// address, then the teardown.
func stopWithSnapshot(t *testing.T, root, sandboxID, ip string) {
	t.Helper()
	writeStopMeta(t, root, sandboxID, ip)
	settleStoppedIP(sandboxID, filepath.Join(root, "vms", sandboxID), ip, true)
}

func TestAStopHoldsTheAddressWithoutWaitingForAnAgentRestart(t *testing.T) {
	root := t.TempDir()
	withPool(t, root)

	stopWithSnapshot(t, root, "sbx_stopper", "10.42.1.15")

	if !isReserved("10.42.1.15") {
		t.Fatal("a stop must hold the address immediately — waiting for the next agent " +
			"restart to reserve it is the whole bug")
	}
}

func TestStopStartStopKeepsTheReservation(t *testing.T) {
	// The reported cycle, exactly. The FIRST stop is protected either way (the
	// startup pass covers it); it is the stop AFTER a resume that was naked.
	root := t.TempDir()
	withPool(t, root)
	stopWithSnapshot(t, root, "sbx_cycle", "10.42.1.15")

	// start: the owner reclaims its own address, which consumes the reservation.
	if _, err := reclaimGuestIP("sbx_cycle", "10.42.1.15"); err != nil {
		t.Fatalf("the owner must get its own address back: %v", err)
	}

	// stop again.
	stopWithSnapshot(t, root, "sbx_cycle", "10.42.1.15")

	if !isReserved("10.42.1.15") {
		t.Fatal("after stop→start→stop the address was unprotected and the next create took it")
	}
	// And it is a RESERVATION, not an anonymous occupancy: this box must still be
	// able to resume onto it. Merely keeping usedIPs set would refuse the owner
	// its own address (the 2026-08-07 20:38 regression).
	if _, err := reclaimGuestIP("sbx_cycle", "10.42.1.15"); err != nil {
		t.Fatalf("the owner must still be able to resume onto its held address: %v", err)
	}
}

func TestAFreshCreateCannotTakeAStoppedBoxesAddress(t *testing.T) {
	// The property as the user experiences it, driven through the real allocator.
	root := t.TempDir()
	withPool(t, root)
	for i, id := range []string{"sbx_a", "sbx_b", "sbx_c"} {
		stopWithSnapshot(t, root, id, []string{"10.42.1.15", "10.42.1.16", "10.42.1.17"}[i])
	}
	// Each of them resumes and stops again — the state the startup pass does not
	// survive.
	for _, id := range []string{"sbx_a", "sbx_b", "sbx_c"} {
		ip := map[string]string{"sbx_a": "10.42.1.15", "sbx_b": "10.42.1.16", "sbx_c": "10.42.1.17"}[id]
		if _, err := reclaimGuestIP(id, ip); err != nil {
			t.Fatalf("%s resume: %v", id, err)
		}
		stopWithSnapshot(t, root, id, ip)
	}

	taken := map[string]bool{}
	for i := 0; i < 300; i++ {
		_, ip, _, err := allocIP()
		if err != nil {
			break
		}
		taken[ip] = true
	}
	for _, held := range []string{"10.42.1.15", "10.42.1.16", "10.42.1.17"} {
		if taken[held] {
			t.Fatalf("allocIP handed %s to a new sandbox while a stopped box is still holding it — "+
				"that box's next start refuses, falls back to restore_from_backup and loses its guest RAM", held)
		}
	}
}

func TestALiveHolderIsStillRefused(t *testing.T) {
	// We are removing the CAUSE of the conflict, not the guard. A sandbox that is
	// RUNNING on the address must still win against a stale stop-meta claim — a
	// duplicate guest IP is the 2026-08-05 outage (DNS resolves, TCP dies).
	root := t.TempDir()
	withPool(t, root)
	stopWithSnapshot(t, root, "sbx_stale", "10.42.1.188")

	vmsMu.Lock()
	vms["sbx_live"] = &vmEntry{ip: "10.42.1.188"}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); delete(vms, "sbx_live"); vmsMu.Unlock() })

	if _, err := reclaimGuestIP("sbx_stale", "10.42.1.188"); err == nil {
		t.Fatal("a reservation is not an eviction order: the running VM keeps the address")
	}
	// And a third party is refused too.
	if _, err := reclaimGuestIP("sbx_other", "10.42.1.188"); err == nil {
		t.Fatal("#599's refusal must still fire for a genuinely live holder")
	}
}

func TestAWedgedStopThatLeftNoSnapshotReleasesTheAddress(t *testing.T) {
	// POOL-LEAK PROOF, the sharp edge of holding at stop. pauseAndSave's
	// pause-failed / snapshot-failed paths also call stopVMKeepDisk, but they
	// wiped stop-snap/ first and wrote no meta. Those boxes can never resume onto
	// the address, so holding it would pin the slot forever for nothing.
	root := t.TempDir()
	withPool(t, root)
	jail := filepath.Join(root, "vms", "sbx_wedged")
	if err := os.MkdirAll(filepath.Join(jail, "stop-snap"), 0o755); err != nil {
		t.Fatal(err)
	}

	settleStoppedIP("sbx_wedged", jail, "10.42.1.30", true)

	if isReserved("10.42.1.30") {
		t.Fatal("a stop that produced NO snapshot must return its address to the pool")
	}
}

func TestARealStopStillReleasesOnDelete(t *testing.T) {
	// keepDisk=false is delete/stop-for-good: the jaildir goes, so must the hold.
	root := t.TempDir()
	withPool(t, root)
	writeStopMeta(t, root, "sbx_del", "10.42.1.31")

	settleStoppedIP("sbx_del", filepath.Join(root, "vms", "sbx_del"), "10.42.1.31", false)

	if isReserved("10.42.1.31") {
		t.Fatal("a teardown that does not keep the disk must release the address")
	}
}

func TestDeleteArchiveAndMigrationReleaseTheHeldAddress(t *testing.T) {
	// Every path that removes vms/<id> must drop the claim: allocIP never reuses a
	// held address, so an unreleased hold is a permanent one-way drain.
	for _, name := range []string{"delete", "archive", "migrate"} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			withPool(t, root)
			stopWithSnapshot(t, root, "sbx_gone", "10.42.1.40")
			if !isReserved("10.42.1.40") {
				t.Fatal("precondition: held after the stop")
			}

			releaseStoppedIPHold("sbx_gone")

			if isReserved("10.42.1.40") {
				t.Fatalf("%s must release the address — the pool would drain", name)
			}
			// And the exemption goes with it: a later box on this address is a
			// stranger, not an owner.
			if _, err := reclaimGuestIP("sbx_gone", "10.42.1.40"); err != nil {
				t.Fatalf("the freed address is allocatable again: %v", err)
			}
		})
	}
}

func TestReleasingOneClaimantDoesNotFreeAnAddressAnotherStillHolds(t *testing.T) {
	// An address is reused over a host's lifetime, so several stopped boxes
	// legitimately carry it in their stop-meta (prod had NINE on 10.42.1.14).
	// Deleting one must not hand the address to a new create while the others are
	// still stopped on it.
	root := t.TempDir()
	withPool(t, root)
	stopWithSnapshot(t, root, "sbx_one", "10.42.1.14")
	stopWithSnapshot(t, root, "sbx_two", "10.42.1.14")

	releaseStoppedIPHold("sbx_one")

	if !isReserved("10.42.1.14") {
		t.Fatal("sbx_two is still stopped on this address — it must stay held")
	}
	if _, err := reclaimGuestIP("sbx_two", "10.42.1.14"); err != nil {
		t.Fatalf("the remaining claimant must still own it: %v", err)
	}
}

func TestReleasingIsScopedToTheSandbox(t *testing.T) {
	// A neighbour's delete must not free an unrelated box's address.
	root := t.TempDir()
	withPool(t, root)
	stopWithSnapshot(t, root, "sbx_keep", "10.42.1.50")
	stopWithSnapshot(t, root, "sbx_drop", "10.42.1.51")

	releaseStoppedIPHold("sbx_drop")

	if !isReserved("10.42.1.50") {
		t.Fatal("deleting one sandbox released another's address")
	}
	if isReserved("10.42.1.51") {
		t.Fatal("and its own was not released")
	}
}

func TestAFailedResumePutsTheReservationBack(t *testing.T) {
	// reclaimGuestIP consumes the hold. If the resume then fails — setupTAP,
	// egress replay, CH spawn — the box is still stopped, on this host, with a
	// stop-snap naming this address. Releasing it there re-opens exactly the
	// window this fix closes, for the box already having trouble starting.
	root := t.TempDir()
	withPool(t, root)
	stopWithSnapshot(t, root, "sbx_flaky", "10.42.1.60")
	idx, err := reclaimGuestIP("sbx_flaky", "10.42.1.60")
	if err != nil || idx < 0 {
		t.Fatalf("reclaim: %v idx=%d", err, idx)
	}

	holdStoppedIP("sbx_flaky", idx) // what the resume error paths now do

	if !isReserved("10.42.1.60") {
		t.Fatal("a failed resume must leave the address held for the box that is still stopped on it")
	}
	if _, err := reclaimGuestIP("sbx_flaky", "10.42.1.60"); err != nil {
		t.Fatalf("and the retry must be able to take it: %v", err)
	}
}

// SOURCE GUARDS. The behaviour above is reachable only if production actually
// routes through it, and the two mistakes that would restore the bug are both
// invisible to a behavioural test: teardownVM going back to a bare releaseIP,
// and a jaildir-removal path forgetting to drop the claim.
func TestProductionPathsAreWiredToTheHold(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := stripLineComments(string(src))

	td := s[indexOfOrFail(t, s, "func teardownVM("):]
	td = td[:indexOfOrFail(t, td, "\nfunc ")]
	if indexOf(td, "settleStoppedIP(") < 0 {
		t.Fatal("teardownVM must settle the address through settleStoppedIP — a bare releaseIP " +
			"leaves every stop after the agent's last restart unprotected")
	}

	// POOL-LEAK GUARD. Every path that removes vms/<id> must drop the claim with
	// it — a hold whose jaildir is gone can never be resumed onto and never
	// released, so it drains the pool one deleted box at a time (ams-1 carries 761
	// jaildirs). Each site is pinned in its own enclosing block: a single global
	// count would be satisfied by four calls in one place.
	for _, site := range [][2]string{
		{"func removeSandboxLocalArtifacts(", "\nfunc "},           // sandbox.delete
		{"case \"sandbox.archive\":", "\n\tcase \""},               // offloaded to S3
		{"case \"sandbox.delete_dir\":", "\n\tcase \""},            // post-migration cleanup
		{"for _, sid := range resp.ReapDisk {", "orphan jaildirs"}, // heartbeat reaper
	} {
		block := s[indexOfOrFail(t, s, site[0]):]
		block = block[:indexOfOrFail(t, block[1:], site[1])]
		if indexOf(block, "releaseStoppedIPHold(") < 0 {
			t.Fatalf("%q removes vms/<id> without releasing the address hold — the pool drains", site[0])
		}
	}
}

func TestFailedResumeErrorPathsHoldRatherThanRelease(t *testing.T) {
	src, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	s := stripLineComments(string(src))
	lr := s[indexOfOrFail(t, s, "ipIdx, ipErr := reclaimGuestIP("):]
	if indexOf(lr, "releaseIP(ipIdx)") >= 0 {
		t.Fatal("a failed resume must re-hold the address (holdStoppedIP), not return it to the pool: " +
			"the sandbox is still stopped on this host with a stop-snap naming it")
	}
	if indexOf(lr, "holdStoppedIP(sandboxID, ipIdx)") < 0 {
		t.Fatal("no re-hold on the resume error paths")
	}
}

// stripLineComments blanks // lines so a source guard cannot be satisfied by
// prose that merely mentions the call it is meant to pin.
func stripLineComments(s string) string {
	lines := strings.Split(s, "\n")
	for i, ln := range lines {
		if strings.HasPrefix(strings.TrimSpace(ln), "//") {
			lines[i] = ""
		}
	}
	return strings.Join(lines, "\n")
}
