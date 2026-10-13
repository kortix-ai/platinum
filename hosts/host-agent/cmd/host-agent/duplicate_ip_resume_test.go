package main

// A resume must never take an address a live VM is running on.
//
// PROD, 2026-08-11 07:24 on ams-3 (and 2026-08-07 13:19, same host):
//
//   07:24:03  sbx_01KZPQZQ… resumed from stop-snap (ip=10.42.1.188)
//   07:24:09  duplicate guest IP 10.42.1.188: 2 live sandboxes
//             (sbx_01KZ3MZ…, sbx_01KZPQZQ…) — STOPPED the newest
//
// A duplicate guest IP is the 2026-08-05 outage: DNS still resolves, TCP dies,
// and the user reports "no internet" and blames their app. The control plane's
// detector healed it the only way it can — by STOPPING one of two live customer
// sandboxes. Self-healing, but the customer still lost a running box.
//
// TWO INDEPENDENT DEFECTS, both required:
//
//  1. reserveIPsFromStoppedSnaps recorded a stopped sandbox as OWNER of an
//     address a live hypervisor already held. A stop-meta records the address
//     the box had when it stopped; while it sat stopped (196 such boxes on
//     ams-3) the pool legitimately reissued that address to a box that is now
//     running. usedIPs cannot distinguish them — both passes set it — so the
//     live-held set is tracked separately.
//
//  2. reclaimGuestIP's reservation branch returned UNCONDITIONALLY, which put
//     the refusal that names the live holder out of reach for precisely the
//     sandbox most likely to collide. A reservation means "no new create may
//     take this"; it never meant "I may evict a running VM".
//
// Both are fixed, and both tested, because they fail independently: (1) is
// built from /proc at recovery and can be incomplete — it says so itself — and
// (2) reads the VM table at the moment of the claim.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// resetIPState clears the package-level pool so each case starts clean.
func resetIPState(t *testing.T) {
	t.Helper()
	ipMu.Lock()
	for k := range usedIPs {
		delete(usedIPs, k)
	}
	for k := range stoppedIPOwner {
		delete(stoppedIPOwner, k)
	}
	for k := range liveHeldIP {
		delete(liveHeldIP, k)
	}
	for k := range stopClaims {
		delete(stopClaims, k)
	}
	for k := range stopClaimOf {
		delete(stopClaimOf, k)
	}
	ipMu.Unlock()
	vmsMu.Lock()
	for k := range vms {
		delete(vms, k)
	}
	vmsMu.Unlock()
	t.Cleanup(func() {
		ipMu.Lock()
		for k := range usedIPs {
			delete(usedIPs, k)
		}
		for k := range stoppedIPOwner {
			delete(stoppedIPOwner, k)
		}
		for k := range liveHeldIP {
			delete(liveHeldIP, k)
		}
		for k := range stopClaims {
			delete(stopClaims, k)
		}
		for k := range stopClaimOf {
			delete(stopClaimOf, k)
		}
		ipMu.Unlock()
		vmsMu.Lock()
		for k := range vms {
			delete(vms, k)
		}
		vmsMu.Unlock()
	})
}

const collisionIP = "10.42.1.188" // the real address from the incident

// idxOf uses the SAME conversion both reservation passes use, so the test
// indexes the pool exactly as production does rather than re-deriving it.
func idxOf(ip string) int {
	i, ok := recovery.IPOct(ip)
	if !ok {
		panic("bad test IP " + ip)
	}
	return i
}

func TestResumeRefusesAnAddressALiveVMIsOn(t *testing.T) {
	// THE INCIDENT, exactly: this sandbox is a recorded owner of the address
	// (its stop-meta names it) AND another sandbox is live on it right now.
	resetIPState(t)
	idx := idxOf(collisionIP)

	vmsMu.Lock()
	vms["sbx_incumbent"] = &vmEntry{ip: collisionIP}
	vmsMu.Unlock()

	ipMu.Lock()
	usedIPs[idx] = true
	stoppedIPOwner[idx] = map[string]struct{}{"sbx_resuming": {}}
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resuming", collisionIP)
	if err == nil {
		t.Fatalf("reclaim SUCCEEDED (idx=%d) while sbx_incumbent is live on %s — this is the duplicate guest IP that stops a live customer sandbox", got, collisionIP)
	}
	// The operator has to be able to act on this, which means naming the holder.
	if !strings.Contains(err.Error(), "sbx_incumbent") {
		t.Fatalf("refusal does not name the live holder: %v", err)
	}
}

func TestResumeStillGetsItsOwnReservedAddress(t *testing.T) {
	// The guard must not break the resume it was built to protect: reserved for
	// this box, nothing running on it, so it takes it. Without this the fix
	// would silently downgrade every stateful resume to a cold restore and the
	// user loses their guest RAM (the 2026-08-07 regression).
	resetIPState(t)
	idx := idxOf(collisionIP)
	ipMu.Lock()
	usedIPs[idx] = true
	stoppedIPOwner[idx] = map[string]struct{}{"sbx_resuming": {}}
	ipMu.Unlock()

	got, err := reclaimGuestIP("sbx_resuming", collisionIP)
	if err != nil {
		t.Fatalf("refused a sandbox its OWN reserved address with nothing live on it: %v", err)
	}
	if got != idx {
		t.Fatalf("got index %d, want %d", got, idx)
	}
	ipMu.Lock()
	_, stillClaimed := stoppedIPOwner[idx]
	ipMu.Unlock()
	if stillClaimed {
		t.Fatal("claimants not dropped after a real take — a sibling could still collide")
	}
}

func TestStoppedSnapDoesNotClaimALiveHeldAddress(t *testing.T) {
	// DEFECT 1 at its source. A stale stop-meta naming an address a live
	// hypervisor holds must not be recorded as an owner of it.
	resetIPState(t)
	root := t.TempDir()
	prev := dataRoot
	dataRoot = root
	t.Cleanup(func() { dataRoot = prev })

	// Two stopped boxes: one names the live-held address, one names a free one.
	for _, c := range []struct{ id, ip string }{
		{"sbx_stale_claimant", collisionIP},
		{"sbx_legit", "10.42.1.77"},
	} {
		d := filepath.Join(root, "vms", c.id, "stop-snap")
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "stop-meta.json"),
			[]byte(`{"ip":"`+c.ip+`","tap":"pt-tap-1","mac":"02:00:00:00:00:01"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// A live hypervisor holds the collision address (what reserveIPsFromLiveCH
	// records when it finds the running CH in /proc).
	ipMu.Lock()
	usedIPs[idxOf(collisionIP)] = true
	liveHeldIP[idxOf(collisionIP)] = struct{}{}
	ipMu.Unlock()

	reserveIPsFromStoppedSnaps()

	ipMu.Lock()
	_, staleRecorded := stoppedIPOwner[idxOf(collisionIP)]
	legit, legitRecorded := stoppedIPOwner[idxOf("10.42.1.77")]
	ipMu.Unlock()

	if staleRecorded {
		t.Fatal("a stopped box was recorded as owner of an address a LIVE VM holds — its resume would evict the running VM")
	}
	if !legitRecorded {
		t.Fatal("a stopped box lost the reservation for its own free address — its resume would be downgraded to a cold restore")
	}
	if _, ok := legit["sbx_legit"]; !ok {
		t.Fatalf("wrong owner recorded for the free address: %v", legit)
	}
}

func TestSiblingsStillShareAClaimOnAFreeAddress(t *testing.T) {
	// The live-held check must key on liveHeldIP, NOT usedIPs. Sibling stopped
	// boxes legitimately name the same address (prod had NINE on 10.42.1.14) and
	// the first one processed sets usedIPs — so a usedIPs-keyed check would drop
	// every sibling after the first, refusing eight boxes their own address.
	resetIPState(t)
	root := t.TempDir()
	prev := dataRoot
	dataRoot = root
	t.Cleanup(func() { dataRoot = prev })

	for _, id := range []string{"sbx_sib_a", "sbx_sib_b", "sbx_sib_c"} {
		d := filepath.Join(root, "vms", id, "stop-snap")
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "stop-meta.json"),
			[]byte(`{"ip":"10.42.1.14","tap":"pt-tap-2","mac":"02:00:00:00:00:02"}`), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	reserveIPsFromStoppedSnaps()

	ipMu.Lock()
	owners := stoppedIPOwner[idxOf("10.42.1.14")]
	ipMu.Unlock()
	if len(owners) != 3 {
		t.Fatalf("got %d claimant(s) on the shared address, want 3 — siblings were dropped and would be refused their own IP: %v", len(owners), owners)
	}
}

func TestSourceGuardReclaimChecksTheHolderOnTheReservedPath(t *testing.T) {
	// The behavioural test above builds the vms map by hand. Assert the guard is
	// actually inside the reservation branch in source, so it cannot be moved
	// back below the unconditional return and pass anyway.
	raw, err := os.ReadFile("pause.go")
	if err != nil {
		t.Fatal(err)
	}
	src := string(raw)
	start := strings.Index(src, "if owners, ok := stoppedIPOwner[idx]; ok {")
	if start < 0 {
		t.Fatal("reservation branch not found in reclaimGuestIP")
	}
	end := strings.Index(src[start:], "return idx, nil")
	if end < 0 {
		t.Fatal("could not bound the reservation branch")
	}
	branch := src[start : start+end]
	var code strings.Builder
	for _, line := range strings.Split(branch, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "//") {
			continue
		}
		code.WriteString(line)
		code.WriteByte('\n')
	}
	if !strings.Contains(code.String(), `holder != ""`) {
		t.Fatal("the reservation branch no longer refuses when a live VM holds the address — the 2026-08-11 duplicate is back")
	}
}
