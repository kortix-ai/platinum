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
// The set is rebuilt from the templates' meta.json: at boot, by every capture
// before it stops its source, and after the reaper evicts templates. A claim
// whose template is gone holds one address until the next rebuild, which is
// harmless.

import (
	"encoding/json"
	"os"
	"path/filepath"

	"github.com/kortix-ai/platinum/hosts/host-agent/internal/recovery"
)

// templateIPClaims holds the pool index of every snapshot template's baked
// guest address. Guarded by ipMu.
var templateIPClaims = map[int]bool{}

// refreshTemplateIPClaims rebuilds templateIPClaims from
// <dataRoot>/snapshot-templates/*/meta.json.
func refreshTemplateIPClaims() {
	set := map[int]bool{}
	root := filepath.Join(dataRoot, "snapshot-templates")
	entries, _ := os.ReadDir(root)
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
	ipMu.Lock()
	templateIPClaims = set
	ipMu.Unlock()
}
