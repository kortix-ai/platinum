package main

import (
	"strings"
	"testing"
)

// Per-host IP slices, and why the offset alone was not one.
//
// A stopped sandbox carries its guest address in its memory snapshot and cannot
// be re-addressed on restore. So a cross-host resume arrives holding a fixed
// address and starts only if that address is free on the target host. Every host
// runs IP_OFFSET=0, so every host starts at 10.42.1.1 and walks up: on
// 2026-09-18 prod held 49 addresses that were occupied on ALL FIVE hosts, and a
// resume carrying one of them had nowhere to go. 19 starts were refused that day
// with "guest IP ... is already reserved on this host", 22 against 436 successful
// starts.
//
// These pin the window, because a slice that spills on exhaustion is not a slice:
// nextIPNum used to wrap at ipMaxNum back to ipMinNum, walking a busy host
// straight into the range of the host below it.

func withIPSlice(t *testing.T, min, max int) {
	t.Helper()
	ipMu.Lock()
	savedUsed, savedNext := usedIPs, nextIPNum
	savedMin, savedMax := ipSliceMin, ipSliceMax
	usedIPs = map[int]bool{}
	ipSliceMin, ipSliceMax, nextIPNum = min, max, min
	ipMu.Unlock()
	t.Cleanup(func() {
		ipMu.Lock()
		usedIPs, nextIPNum = savedUsed, savedNext
		ipSliceMin, ipSliceMax = savedMin, savedMax
		ipMu.Unlock()
	})
}

func TestUnsetSliceIsTheWholePoolUnchanged(t *testing.T) {
	// Every host in prod runs both knobs unset. That path must allocate exactly
	// what it allocated before this change, or the fix is a fleet-wide
	// re-addressing nobody asked for.
	if got := sliceMinFor(0); got != ipMinNum {
		t.Fatalf("IP_OFFSET=0 must start at the pool floor: got %d want %d", got, ipMinNum)
	}
	if got := sliceMaxFor(0, 0); got != ipMaxNum {
		t.Fatalf("IP_SLICE_SIZE=0 must mean the whole pool: got %d want %d", got, ipMaxNum)
	}
	withIPSlice(t, ipMinNum, ipMaxNum)
	_, ip, _, err := allocIP()
	if err != nil || ip != "10.42.1.1" {
		t.Fatalf("first address off an untouched pool: got %q err=%v, want 10.42.1.1", ip, err)
	}
}

func TestAllocationStaysInsideTheWindow(t *testing.T) {
	// A second host's slice. Nothing it hands out may land in the first host's.
	min, max := ipMinNum+1000, ipMinNum+1009
	withIPSlice(t, min, max)
	seen := map[string]bool{}
	for i := 0; i < 10; i++ {
		n, ip, _, err := allocIP()
		if err != nil {
			t.Fatalf("alloc %d of a 10-address slice failed: %v", i+1, err)
		}
		if n < min || n > max {
			t.Fatalf("allocated %s (%d) outside the slice [%d,%d]", ip, n, min, max)
		}
		if seen[ip] {
			t.Fatalf("allocated %s twice", ip)
		}
		seen[ip] = true
	}
}

func TestExhaustionRefusesInsteadOfTrespassing(t *testing.T) {
	// The whole point. Before the window, wrapping walked into ipMinNum — the
	// neighbouring host's addresses — and handed them out as if they were free.
	min, max := ipMinNum+1000, ipMinNum+1002
	withIPSlice(t, min, max)
	for i := 0; i < 3; i++ {
		if _, _, _, err := allocIP(); err != nil {
			t.Fatalf("alloc %d of 3 failed early: %v", i+1, err)
		}
	}
	_, ip, _, err := allocIP()
	if err == nil {
		t.Fatalf("a full slice handed out %s instead of refusing", ip)
	}
	if !strings.Contains(err.Error(), "slice") || !strings.Contains(err.Error(), "IP_OFFSET") {
		t.Fatalf("exhaustion must name the window an operator has to widen: %v", err)
	}
	ipMu.Lock()
	leaked := false
	for n := range usedIPs {
		if n < min || n > max {
			leaked = true
		}
	}
	ipMu.Unlock()
	if leaked {
		t.Fatal("exhausting the slice reserved an address outside it")
	}
}

func TestWrapReusesTheSliceNotTheNeighbour(t *testing.T) {
	min, max := ipMinNum+1000, ipMinNum+1002
	withIPSlice(t, min, max)
	first, _, _, err := allocIP()
	if err != nil {
		t.Fatalf("first alloc: %v", err)
	}
	for i := 0; i < 2; i++ {
		if _, _, _, err := allocIP(); err != nil {
			t.Fatalf("fill: %v", err)
		}
	}
	releaseIP(first)
	n, ip, _, err := allocIP()
	if err != nil {
		t.Fatalf("after releasing one slot the slice must serve again: %v", err)
	}
	if n != first {
		t.Fatalf("wrap handed out %s (%d), want the released %d", ip, n, first)
	}
}

func TestSliceBoundsClampRatherThanEscapeThePool(t *testing.T) {
	// host.env is edited by hand. A typo must cost a bad slice, never an address
	// the bridge does not route.
	if got := sliceMinFor(1 << 20); got != ipMinNum {
		t.Fatalf("an offset past the pool must fall back to the floor: got %d", got)
	}
	if got := sliceMinFor(-5); got != ipMinNum {
		t.Fatalf("a negative offset must fall back to the floor: got %d", got)
	}
	if got := sliceMaxFor(0, 1<<20); got != ipMaxNum {
		t.Fatalf("a size past the pool must clamp to the ceiling: got %d", got)
	}
}

func TestReclaimAcceptsAnAddressFromAnotherHostsSlice(t *testing.T) {
	// The case the whole change exists to serve: a sandbox that was created on
	// host A resumes on host B still holding A's address. B must be able to claim
	// it even though B would never ALLOCATE there — otherwise disjoint slices
	// would make every cross-host resume impossible instead of always possible.
	withIPSlice(t, ipMinNum+1000, ipMinNum+1009)
	vmsMu.Lock()
	savedVMs := vms
	vms = map[string]*vmEntry{}
	vmsMu.Unlock()
	t.Cleanup(func() { vmsMu.Lock(); vms = savedVMs; vmsMu.Unlock() })

	const foreign = "10.42.1.2" // squarely inside host A's slice, not ours
	idx, err := reclaimGuestIP("sbx_carried", foreign)
	if err != nil {
		t.Fatalf("a carried address from another host's slice must be claimable: %v", err)
	}
	if want := (1 << 8) | 2; idx != want {
		t.Fatalf("reclaim returned idx %d, want %d", idx, want)
	}
	ipMu.Lock()
	held := usedIPs[idx]
	ipMu.Unlock()
	if !held {
		t.Fatal("a successful reclaim must mark the address used")
	}
}
