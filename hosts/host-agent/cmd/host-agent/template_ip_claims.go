package main

// template_ip_claims.go: the guest addresses baked into this host's snapshot
// templates are never handed to a new sandbox.
//
// A capture's guest keeps the address it had when it was snapshotted
// (snapshotMeta.GuestIP), and the capture then stops its source VM, which
// returns that address to the pool. Every warm fork of the template wakes up
// holding it, bound on its TAP (snapshot.go bindBaked), until its own
// reconfigure_net moves it. If allocIP handed that same address to fork X while
// a sibling fork Y was still between its bridge attach and its move, Y would
// answer ARP and reset :8000 for it, and X's IP verify (verifyGuestOnIP) would
// pass on Y's answer even when X's own move failed: X handed out on an address
// it does not hold (#4434). allocIP now skips every template's baked address,
// in both of its passes, like a stopped sandbox's claim (stopClaims).
//
// A capture adds its address (claimTemplateIP) before it stops its source. The
// set is rebuilt from the templates' meta.json at boot and after the reaper
// evicts templates, which is when an address is given back: a recapture keeps
// the old address claimed while forks of the old capture may still answer for
// it. A claim whose template is gone holds one address until the next rebuild,
// which is harmless. templateClaimsMu serializes the adds and rebuilds, so a
// rebuild that read the directory before a capture wrote its meta.json cannot
// swap that capture's claim away.

import (
	"encoding/json"
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// templateIPClaims holds the pool index of every snapshot template's baked
// guest address. Read and written under ipMu; templateClaimsMu (taken first)
// serializes claimTemplateIP and refreshTemplateIPClaims.
var (
	templateIPClaims = map[int]bool{}
	templateClaimsMu sync.Mutex
)

// claimTemplateIP adds one template's baked address to the claims.
func claimTemplateIP(ip string) {
	idx, ok := recovery.IPOct(ip)
	if !ok {
		return
	}
	templateClaimsMu.Lock()
	defer templateClaimsMu.Unlock()
	ipMu.Lock()
	templateIPClaims[idx] = true
	ipMu.Unlock()
}

// refreshTemplateIPClaims rebuilds templateIPClaims from
// <dataRoot>/snapshot-templates/*/meta.json.
func refreshTemplateIPClaims() {
	templateClaimsMu.Lock()
	defer templateClaimsMu.Unlock()
	set := map[int]bool{}
	root := filepath.Join(dataRoot, "snapshot-templates")
	entries, err := os.ReadDir(root)
	if err != nil && !os.IsNotExist(err) {
		log.Printf("[host-agent] template IP claims: read %s: %v (keeping the current claims)", root, err)
		return
	}
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(root, e.Name(), "meta.json"))
		if err != nil {
			continue
		}
		var m snapshotMeta
		if json.Unmarshal(b, &m) != nil || m.GuestIP == "" {
			continue
		}
		if idx, ok := recovery.IPOct(m.GuestIP); ok {
			set[idx] = true
		}
	}
	// The address every warm-capture builder boots on and every warm image
	// wakes up holding, while flags.snapshot_warm_capture or any org's
	// snapshotWarmCapture is on (snapshot_warm.go warmCaptureOn).
	if warmCaptureOn() {
		set[warmBuilderIPIdx()] = true
	}
	ipMu.Lock()
	templateIPClaims = set
	ipMu.Unlock()
}
