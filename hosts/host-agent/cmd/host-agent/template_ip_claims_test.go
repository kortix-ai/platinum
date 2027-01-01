package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func withTemplateIPClaims(t *testing.T) {
	t.Helper()
	old := dataRoot
	dataRoot = t.TempDir()
	t.Cleanup(func() {
		dataRoot = old
		ipMu.Lock()
		templateIPClaims = map[int]bool{}
		ipMu.Unlock()
	})
}

func writeTemplateMeta(t *testing.T, name, guestIP string) {
	t.Helper()
	d := filepath.Join(dataRoot, "snapshot-templates", name)
	if err := os.MkdirAll(d, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(d, "meta.json"), []byte(`{"name":"`+name+`","guestIp":"`+guestIP+`","guestMac":"02:42:00:00:09:09"}`), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A snapshot template's baked address is never handed to a new sandbox: every
// fork of the template wakes up holding it until its own move, and a sibling
// answering for it would pass another fork's IP verify (#4434).
func TestAllocIPSkipsATemplatesBakedAddress(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	withTemplateIPClaims(t)
	writeTemplateMeta(t, "stateful-tpl_browser", claimAddr)
	refreshTemplateIPClaims()
	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatalf("allocIP handed out %s, the address every fork of a snapshot template wakes up holding", claimAddr)
	}
}

// The set follows the templates on disk: a template that is gone frees its address.
func TestTemplateIPClaimsFollowTheTemplatesOnDisk(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	withTemplateIPClaims(t)
	writeTemplateMeta(t, "stateful-tpl_a", claimAddr)
	refreshTemplateIPClaims()
	ipMu.Lock()
	claimed := templateIPClaims[claimIdx]
	ipMu.Unlock()
	if !claimed {
		t.Fatalf("%s from a template's meta.json is not claimed", claimAddr)
	}
	if err := os.RemoveAll(filepath.Join(dataRoot, "snapshot-templates", "stateful-tpl_a")); err != nil {
		t.Fatal(err)
	}
	refreshTemplateIPClaims()
	if got := allocFrom(t, claimIdx); got != claimIdx {
		t.Fatalf("an evicted template's address stays claimed: allocIP gave %d, want %d", got, claimIdx)
	}
}

// A capture claims its source's address before it stops the source (which
// returns that address to the pool).
func TestSnapshotTemplateClaimsTheBakedAddressBeforeStoppingItsSource(t *testing.T) {
	fn := funcBody(t, readSource(t, "snapshot.go"), "func snapshotTemplate(")
	claim := strings.Index(fn, "claimTemplateIP(v.ip)")
	stop := strings.Index(fn, "// Source no longer needed — kill it so its IP/TAP get released.\n\tstopVM(sandboxID)")
	if claim < 0 || stop < 0 || claim > stop {
		t.Fatalf("snapshotTemplate must claim its baked address before stopVM releases the source's address (claim at %d, stop at %d)", claim, stop)
	}
}

// A capture adds its claim; it does not rebuild the set, so a recaptured
// template's old address stays claimed until the reaper or a boot rebuilds it
// (old forks may still answer for it).
func TestClaimTemplateIPAddsWithoutDroppingOthers(t *testing.T) {
	withTemplateIPClaims(t)
	writeTemplateMeta(t, "stateful-tpl_a", "10.42.9.9")
	refreshTemplateIPClaims()
	claimTemplateIP("10.42.9.10") // a capture whose meta.json was replaced since
	ipMu.Lock()
	a, b := templateIPClaims[(9<<8)|9], templateIPClaims[(9<<8)|10]
	ipMu.Unlock()
	if !a || !b {
		t.Fatalf("claims after a capture: 10.42.9.9=%v 10.42.9.10=%v, want both", a, b)
	}
}

// The reaper gives an evicted template's address back.
func TestReaperRefreshesTemplateIPClaimsAfterEvicting(t *testing.T) {
	fn := funcBody(t, readSource(t, "reaper.go"), "func sweepUnusedSnapshotTemplates(")
	if !strings.Contains(fn, "refreshTemplateIPClaims()") {
		t.Fatal("sweepUnusedSnapshotTemplates evicts templates without refreshing their baked-address claims")
	}
}
