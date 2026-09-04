package main

// The agent half of the CROSS-LANGUAGE peer-group contract.
//
// testdata/peergroups.wire.json is written by the control plane and asserted
// there too (apps/api/src/peerGroups.wire.test.ts). This test proves the agent
// still consumes it, and — more importantly — that it turns into the nft
// elements it is supposed to.
//
// The failure this guards against is silent. If the CP renames a field, the
// agent parses an object with no matching keys, gets zero groups, and WITHDRAWS
// every peer element: guest-to-guest traffic goes back to being dropped,
// ensembles stop forming, and the only symptom is a durability property quietly
// ceasing to hold. Nothing logs an error, because nothing went wrong as far as
// either side can tell.

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestPeerGroupWireFixtureParsesIntoTheAgentsShape(t *testing.T) {
	raw, err := os.ReadFile("testdata/peergroups.wire.json")
	if err != nil {
		t.Fatal(err)
	}
	// Decoded through a struct with the SAME field tags the heartbeat handler
	// uses, so this fails if either the tag or the CP's key moves.
	var resp struct {
		PeerGroups []peerGroupWire `json:"peerGroups"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.PeerGroups) != 2 {
		t.Fatalf("parsed %d groups from the CP's own fixture — a field name has drifted: %+v",
			len(resp.PeerGroups), resp.PeerGroups)
	}
	if resp.PeerGroups[0].ID != "org_aaa" || len(resp.PeerGroups[0].Sandboxes) != 2 {
		t.Fatalf("group 0 did not decode: %+v", resp.PeerGroups[0])
	}
	if resp.PeerGroups[1].ID != "org_bbb" || len(resp.PeerGroups[1].Sandboxes) != 3 {
		t.Fatalf("group 1 did not decode: %+v", resp.PeerGroups[1])
	}
}

// The whole point of the wire: these ids, resolved against this agent's own
// vms map, become exactly these nft elements and no others.
func TestPeerGroupWireFixtureProducesTheExpectedRuleset(t *testing.T) {
	raw, err := os.ReadFile("testdata/peergroups.wire.json")
	if err != nil {
		t.Fatal(err)
	}
	var resp struct {
		PeerGroups []peerGroupWire `json:"peerGroups"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatal(err)
	}

	r := newRecorder()
	r.install(t)
	peerTables(r, nil, nil, nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_01A": {tapName: "pt-tap-1", ip: "10.42.0.1"},
		"sbx_01B": {tapName: "pt-tap-2", ip: "10.42.0.2"},
		"sbx_02X": {tapName: "pt-tap-3", ip: "10.42.0.3"},
		"sbx_02Y": {tapName: "pt-tap-4", ip: "10.42.0.4"},
		// sbx_02Z is NOT on this host: the CP names it, the agent skips it.
	})
	setPeerGroupsForTest(t, resp.PeerGroups)
	reconcilePeerSets()

	got := strings.Join(r.cmds, "\n")
	// org_aaa: one pair, both directions, both layers.
	for _, want := range []string{
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-1" . "pt-tap-2" }`,
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-2" . "pt-tap-1" }`,
		`add element inet platinum_filter peer_ips { 10.42.0.1 . 10.42.0.2 }`,
		`add element inet platinum_filter peer_ips { 10.42.0.2 . 10.42.0.1 }`,
		// org_bbb: the two members this host actually runs.
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-3" . "pt-tap-4" }`,
		`add element bridge pt_l2_v1 peer_pairs { "pt-tap-4" . "pt-tap-3" }`,
	} {
		if !strings.Contains(got, want) {
			t.Fatalf("missing %q in:\n%s", want, got)
		}
	}
	// The absent member contributes nothing — there is no interface to name.
	if strings.Contains(got, "sbx_02Z") {
		t.Fatalf("a sandbox this host does not run reached the ruleset:\n%s", got)
	}
	// AND THE ONE THAT MATTERS: no element crosses the two orgs.
	orgA := map[string]bool{"pt-tap-1": true, "pt-tap-2": true, "10.42.0.1": true, "10.42.0.2": true}
	orgB := map[string]bool{"pt-tap-3": true, "pt-tap-4": true, "10.42.0.3": true, "10.42.0.4": true}
	for _, line := range r.cmds {
		if !strings.Contains(line, "peer_") {
			continue
		}
		a, b := false, false
		for k := range orgA {
			if strings.Contains(line, k) {
				a = true
			}
		}
		for k := range orgB {
			if strings.Contains(line, k) {
				b = true
			}
		}
		if a && b {
			t.Fatalf("element crosses the org boundary: %q", line)
		}
	}
}

// The silent-failure case, made loud: a fixture whose keys do not match yields
// zero groups, and zero groups WITHDRAWS everything. This asserts that the
// withdrawal really is what a drift produces, so the test above is guarding
// something real rather than a shape that would fail some other way first.
func TestAFieldRenameWouldSilentlyWithdrawEveryPeer(t *testing.T) {
	var resp struct {
		PeerGroups []peerGroupWire `json:"peerGroups"`
	}
	// The same document with `sandboxes` renamed — what a CP-side refactor looks
	// like on the wire.
	drifted := `{"peerGroups":[{"id":"org_aaa","members":["sbx_01A","sbx_01B"]}]}`
	if err := json.Unmarshal([]byte(drifted), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.PeerGroups) != 1 {
		t.Fatal("the group object itself still parses")
	}
	if len(resp.PeerGroups[0].Sandboxes) != 0 {
		t.Fatal("expected the renamed field to decode as empty")
	}

	r := newRecorder()
	r.install(t)
	// A host with live peering, about to receive the drifted answer.
	peerTables(r,
		[][2]string{{"pt-tap-1", "pt-tap-2"}, {"pt-tap-2", "pt-tap-1"}},
		[][2]string{{"10.42.0.1", "10.42.0.2"}},
		nil)
	setVMsByID(t, map[string]*vmEntry{
		"sbx_01A": {tapName: "pt-tap-1", ip: "10.42.0.1"},
		"sbx_01B": {tapName: "pt-tap-2", ip: "10.42.0.2"},
	})
	setPeerGroupsForTest(t, resp.PeerGroups)
	reconcilePeerSets()

	got := strings.Join(r.cmds, "\n")
	if !strings.Contains(got, `delete element bridge pt_l2_v1 peer_pairs`) {
		t.Fatalf("expected a drifted wire to WITHDRAW peering (that is the silent failure):\n%s", got)
	}
	if strings.Contains(got, "add element") {
		t.Fatalf("a drifted wire must not add anything:\n%s", got)
	}
}
