package main

// A box whose stop snapshot arrives from S3 (sandbox.fetch_snap, or the
// authoritative fetch inside sandbox.start) carries its guest IP exactly like a
// box that stopped here. It was never registered as a claimant, so when a
// STOPPED box on the target held the same address the start was refused with
// "already reserved on this host (live hypervisor or in-flight allocation)"
// although nothing ran on it.
//
// PROD 2026-10-15, 24 h: 242 such refusals, 241 with a stopped or archived
// holder and none with a live one; 195 after a fetch_snap, 39 by the precheck
// before the inline fetch.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fetchedStopMeta lays down what a successful fetch publishes: the jail with a
// memory stop-meta naming ip.
func fetchedStopMeta(t *testing.T, sandboxID, ip string) string {
	t.Helper()
	writeStopMeta(t, dataRoot, sandboxID, ip)
	return filepath.Join(dataRoot, "vms", sandboxID)
}

// The prod sequence: a box stopped here holds the address; another box whose
// image carries the same address is fetched here and started.
func TestAFetchedBoxMayTakeAnAddressOnlyAStoppedBoxHolds(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	withDataRoot(t, t.TempDir())
	holdStoppedIP("sbx_stopped_here", claimIdx)

	// Before its fetch registers anything, the precheck must not refuse it…
	if err := startResumeIPPrecheck("sbx_arriving", claimAddr, &SnapRefs{MemManifestKey: "mem"}); err != nil {
		t.Fatalf("precheck refused an address only a stopped box holds: %v", err)
	}
	// …and it must take nothing.
	ipMu.Lock()
	_, took := stoppedIPOwner[claimIdx]["sbx_arriving"]
	ipMu.Unlock()
	if took {
		t.Fatal("the precheck registered a claim")
	}

	// The fetch lands its stop-meta and registers the claim (what fetch_snap and
	// the inline fetch now do), so the real claim succeeds.
	jail := fetchedStopMeta(t, "sbx_arriving", claimAddr)
	if !reserveStoppedIPFromJail("sbx_arriving", jail) {
		t.Fatal("the fetched stop-meta was not registered beside the stopped holder")
	}
	if err := precheckResumeIP("sbx_arriving", claimAddr); err != nil {
		t.Fatalf("loadAndResume's own precheck refused the registered box: %v", err)
	}
	if idx, err := reclaimGuestIP("sbx_arriving", claimAddr); err != nil || idx != claimIdx {
		t.Fatalf("reclaim = %d, %v; want %d", idx, err, claimIdx)
	}

	// While it runs, the stopped holder is the one refused: never two VMs on it.
	trackFakeVM("sbx_arriving", claimAddr)
	if _, err := reclaimGuestIP("sbx_stopped_here", claimAddr); err == nil {
		t.Fatal("the stopped holder took the address from the running box")
	}
}

// A live occupant is a real conflict, arriving or not.
func TestAFetchedBoxIsStillRefusedALiveAddress(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	withDataRoot(t, t.TempDir())
	ipMu.Lock()
	usedIPs[claimIdx] = true // a live hypervisor or an in-flight create
	ipMu.Unlock()
	if err := startResumeIPPrecheck("sbx_arriving", claimAddr, &SnapRefs{MemManifestKey: "mem"}); err == nil {
		t.Fatal("precheck allowed an address a live occupant holds")
	}
	jail := fetchedStopMeta(t, "sbx_arriving", claimAddr)
	if reserveStoppedIPFromJail("sbx_arriving", jail) {
		t.Fatal("a live address became a stopped hold")
	}
	if _, err := reclaimGuestIP("sbx_arriving", claimAddr); err == nil {
		t.Fatal("the fetched box took a live address")
	}

	resetIPState(t)
	trackFakeVM("sbx_live", claimAddr)
	holdStoppedIP("sbx_stopped_here", claimIdx) // an owner set beside a tracked VM
	if err := precheckArrivingResumeIP("sbx_arriving", claimAddr); err == nil {
		t.Fatal("precheck allowed an address a tracked VM is running on")
	}
}

// The arriving rule answers; it never takes.
func TestArrivingPrecheckNeverCommits(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	holdStoppedIP("sbx_stopped_here", claimIdx)
	if _, err := claimGuestIP("sbx_arriving", claimAddr, true, true); err == nil {
		t.Fatal("a commit with arriving=true took an address the box holds no claim on")
	}
}

// Both fetch paths register the claim after a successful download. Source-order
// guards, because the handlers need S3 to run.
func TestBothFetchPathsRegisterTheFetchedClaim(t *testing.T) {
	src, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatal(err)
	}
	s := string(src)
	for _, c := range []struct{ name, download string }{
		{"sandbox.fetch_snap", "ferr := downloadVMDirFromS3(fctx, p.SandboxID, jailDir, p.Refs)"},
		{"sandbox.start authoritative fetch", "if err := downloadVMDirFromS3WithLifecycle(fctx, p.SandboxID, jailDir, *p.SnapRefs, true, true, false); err != nil {"},
	} {
		at := strings.Index(s, c.download)
		if at < 0 {
			t.Fatalf("%s: download call not found", c.name)
		}
		window := s[at:]
		if end := strings.Index(window[1:], "\n\tcase \""); end > 0 {
			window = window[:end]
		}
		if r := strings.Index(window, "reserveStoppedIPFromJail(p.SandboxID, jailDir)"); r < 0 || r > 900 {
			t.Fatalf("%s does not register the fetched claim right after the download", c.name)
		}
	}
}
