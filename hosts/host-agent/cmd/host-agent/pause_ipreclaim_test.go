package main

import (
	"fmt"
	"strings"
	"sync"
	"testing"
)

// Behavioural fence for the resume-side half of the duplicate-guest-IP bug.
//
// A stop releases the sandbox's address back into the pool, so while the box is
// stopped allocIP can hand 10.42.X.Y to a brand-new sandbox. loadAndResume used
// to walk straight back onto its old address with an unconditional
// usedIPs[idx] = true — no check, no owner, no error. Two live guests then share
// one address and ARP-fight: DNS still answers, every TCP connection dies, both
// rows read 'running'.
//
// These drive the REAL reclaim that loadAndResume calls, against the REAL
// allocator globals, and assert the state transitions — who ends up owning the
// slot, what allocIP hands out afterwards, and what the caller has left to
// release.

// withCleanIPPool isolates a test from the package-global allocator state and
// restores it afterwards, so these can run in any order alongside the rest of
// the suite.
func withCleanIPPool(t *testing.T) {
	t.Helper()
	ipMu.Lock()
	savedUsed, savedNext, savedClaims, savedClaimOf := usedIPs, nextIPNum, stopClaims, stopClaimOf
	usedIPs, nextIPNum = map[int]bool{}, ipMinNum
	stopClaims, stopClaimOf = map[int]map[string]struct{}{}, map[string]int{}
	ipMu.Unlock()
	vmsMu.Lock()
	savedVMs := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() {
		ipMu.Lock()
		usedIPs, nextIPNum, stopClaims, stopClaimOf = savedUsed, savedNext, savedClaims, savedClaimOf
		ipMu.Unlock()
		vmsMu.Lock()
		vms = savedVMs
		vmsMu.Unlock()
	})
}

func ipReserved(idx int) bool {
	ipMu.Lock()
	defer ipMu.Unlock()
	return usedIPs[idx]
}

func trackFakeVM(id, ip string) {
	vmsMu.Lock()
	vms[id] = &vmEntry{ip: ip}
	vmsMu.Unlock()
}

// The ordinary case: nothing else took the address while the box was stopped,
// so the resume gets its identity back and the pool stops handing it out.
func TestReclaimGuestIPTakesBackAFreeSlot(t *testing.T) {
	withCleanIPPool(t)

	idx, err := reclaimGuestIP("sbx_resume", "10.42.1.7")
	if err != nil {
		t.Fatalf("free slot should be re-claimable, got %v", err)
	}
	if want := (1 << 8) | 7; idx != want {
		t.Fatalf("idx = %d, want %d", idx, want)
	}
	if !ipReserved(idx) {
		t.Fatal("re-claimed slot is not marked used — allocIP would hand it out again")
	}
	// And the allocator must now route around it.
	for i := 0; i < 64; i++ {
		_, ip, _, aerr := allocIP()
		if aerr != nil {
			t.Fatalf("allocIP: %v", aerr)
		}
		if ip == "10.42.1.7" {
			t.Fatal("allocIP handed out the address the resume just re-claimed")
		}
	}
}

// The bug itself: the address was re-issued to another sandbox while this one
// was stopped. The resume must not take it — the guest cannot be moved off the
// address baked into its restored memory image, so proceeding means two guests
// on one IP.
func TestReclaimGuestIPRefusesASlotHeldByAnotherVM(t *testing.T) {
	withCleanIPPool(t)

	const addr = "10.42.3.9"
	idx := (3 << 8) | 9
	trackFakeVM("sbx_newcomer", addr)
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resume", addr)
	if err == nil {
		t.Fatalf("resume re-claimed %s while sbx_newcomer is live on it (duplicate guest IP minted); idx=%d", addr, got)
	}
	if !strings.Contains(err.Error(), "sbx_newcomer") {
		t.Errorf("error must name the current holder so an operator can act, got: %v", err)
	}
	if got != -1 {
		t.Errorf("a refused re-claim must return -1 so the caller has nothing to release, got %d", got)
	}
	if !ipReserved(idx) {
		t.Error("the live VM's reservation was dropped by the refusal")
	}
}

// The reservation taken from live hypervisors at startup has no vms[] entry
// behind it (that is exactly the VM recovery could not rebuild). It is still a
// real occupant, so the resume must refuse it too.
func TestReclaimGuestIPRefusesASlotReservedWithoutATrackedOwner(t *testing.T) {
	withCleanIPPool(t)

	const addr = "10.42.1.2" // the node-4 address from the original collision
	idx := (1 << 8) | 2
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resume", addr)
	if err == nil {
		t.Fatalf("resume re-claimed %s over a startup reservation; idx=%d", addr, got)
	}
	if got != -1 {
		t.Errorf("got idx %d, want -1", got)
	}
	if !ipReserved(idx) {
		t.Error("the untracked occupant's reservation was dropped")
	}
}

// At-least-once command delivery means a sandbox.start can arrive twice. The
// second one must not report a collision with the box's own reservation.
func TestReclaimGuestIPIsReentrantForItsOwnReservation(t *testing.T) {
	withCleanIPPool(t)

	const addr = "10.42.2.4"
	idx := (2 << 8) | 4
	trackFakeVM("sbx_resume", addr)
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resume", addr)
	if err != nil {
		t.Fatalf("a redelivered start for the box that already holds %s must not fail: %v", addr, err)
	}
	if got != idx {
		t.Fatalf("idx = %d, want %d", got, idx)
	}
	if !ipReserved(idx) {
		t.Error("own reservation lost")
	}
}

// stop-meta written before the IP was recorded (or hand-edited) leaves nothing
// to claim. The resume proceeds with -1 and the caller's `if ipIdx >= 0` guard
// skips the release, exactly as before.
func TestReclaimGuestIPIgnoresNonPoolAddresses(t *testing.T) {
	withCleanIPPool(t)

	for _, addr := range []string{"", "not-an-ip", "192.168.0.5", "10.43.1.1"} {
		idx, err := reclaimGuestIP("sbx_resume", addr)
		if err != nil {
			t.Errorf("%q: unexpected error %v", addr, err)
		}
		if idx != -1 {
			t.Errorf("%q: idx = %d, want -1", addr, idx)
		}
	}
	ipMu.Lock()
	n := len(usedIPs)
	ipMu.Unlock()
	if n != 0 {
		t.Errorf("non-pool addresses reserved %d slot(s)", n)
	}
}

// A resume never falls back to allocIP, so an otherwise-exhausted pool cannot
// block a box from coming back onto the address it already owns. The inverse
// still refuses: full pool INCLUDING our slot means somebody else has it.
func TestReclaimGuestIPOnAnExhaustedPool(t *testing.T) {
	withCleanIPPool(t)

	const addr = "10.42.7.7"
	idx := (7 << 8) | 7
	ipMu.Lock()
	for n := ipMinNum; n <= ipMaxNum; n++ {
		usedIPs[n] = true
	}
	delete(usedIPs, idx) // everything taken except the resuming box's own slot
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resume", addr)
	if err != nil {
		t.Fatalf("resume onto its OWN free slot must survive an exhausted pool: %v", err)
	}
	if got != idx {
		t.Fatalf("idx = %d, want %d", got, idx)
	}
	// That was the last free address: creates are now out of pool, the resume
	// is not, because it never goes near allocIP.
	if _, ip, _, aerr := allocIP(); aerr == nil {
		t.Fatalf("pool should be exhausted for new sandboxes, allocIP returned %s", ip)
	}

	// Now the same slot is occupied: refuse, and leave the occupant alone.
	if _, err := reclaimGuestIP("sbx_other", addr); err == nil {
		t.Fatal("a full pool with our slot taken must refuse, not double-allocate")
	}
}

// The failure paths in loadAndResume release the index they were handed. Pin
// the round-trip: a claimed slot comes back to the pool, and a REFUSED claim
// leaves the caller nothing to release — which is what stops a failed resume
// from freeing the victim's address and minting a third guest on it.
func TestReclaimGuestIPReleaseRoundTrip(t *testing.T) {
	withCleanIPPool(t)

	const addr = "10.42.5.5"
	idx, err := reclaimGuestIP("sbx_resume", addr)
	if err != nil {
		t.Fatal(err)
	}
	if idx >= 0 {
		releaseIP(idx) // mirrors the setupTAP / ch-start error paths
	}
	if ipReserved(idx) {
		t.Fatal("failed resume leaked its slot")
	}

	// Same address, now genuinely owned by a live VM, and this resume fails.
	trackFakeVM("sbx_victim", addr)
	ipMu.Lock()
	usedIPs[idx] = true
	ipMu.Unlock()
	bad, err := reclaimGuestIP("sbx_resume", addr)
	if err == nil {
		t.Fatal("expected refusal")
	}
	if bad >= 0 {
		releaseIP(bad) // the caller's cleanup convention, applied verbatim
	}
	if !ipReserved(idx) {
		t.Fatal("the refused resume's cleanup freed the LIVE VM's address — a third sandbox can now be handed it")
	}
}

// Interleaving: a resume re-claiming its old address while creates are pulling
// from the pool. The address must end up with exactly one owner. Without the
// compare-and-set both win, which is precisely how the collision is minted.
func TestReclaimGuestIPRacesAllocIP(t *testing.T) {
	for round := 0; round < 200; round++ {
		func() {
			withCleanIPPool(t)
			const addr = "10.42.4.4"
			idx := (4 << 8) | 4
			ipMu.Lock()
			nextIPNum = idx // allocIP's very first candidate is the contested slot
			ipMu.Unlock()

			var wg sync.WaitGroup
			var allocIPStr string
			var allocErr, reclaimErr error
			wg.Add(2)
			go func() {
				defer wg.Done()
				_, allocIPStr, _, allocErr = allocIP()
			}()
			go func() {
				defer wg.Done()
				_, reclaimErr = reclaimGuestIP("sbx_resume", addr)
			}()
			wg.Wait()

			if allocErr != nil {
				t.Fatalf("round %d: allocIP: %v", round, allocErr)
			}
			gotByCreate := allocIPStr == addr
			gotByResume := reclaimErr == nil
			if gotByCreate && gotByResume {
				t.Fatalf("round %d: %s handed to BOTH a new sandbox and the resuming one", round, addr)
			}
			if !gotByCreate && !gotByResume {
				t.Fatalf("round %d: nobody got %s (resume refused: %v)", round, addr, reclaimErr)
			}
		}()
	}
}

// Sanity: the index the reclaim returns is the same encoding allocIP/releaseIP
// use, so releasing it actually frees the address the guest holds.
func TestReclaimGuestIPIndexMatchesAllocEncoding(t *testing.T) {
	withCleanIPPool(t)

	for _, tc := range []struct{ hi, lo int }{{1, 1}, {1, 254}, {99, 99}, {255, 254}} {
		addr := fmt.Sprintf("10.42.%d.%d", tc.hi, tc.lo)
		idx, err := reclaimGuestIP("sbx_resume", addr)
		if err != nil {
			t.Fatalf("%s: %v", addr, err)
		}
		if encodeIP(idx) != addr {
			t.Fatalf("%s: index %d encodes back to %s", addr, idx, encodeIP(idx))
		}
		releaseIP(idx)
	}
}
