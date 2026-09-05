package main

import "testing"

// The heartbeat reports what peer reconciliation could and could not do, so a
// cell that cannot reach its neighbour is diagnosable from the control plane:
// a member this host has no TAP for is counted, a group that shrinks below two
// bindable members is not "resolved".
func TestPeerStatsCountSkippedMembersAndResolvedGroups(t *testing.T) {
	l2Mu.Lock()
	prevVMs, prevGroups, prevStats := vms, peerGroups, peerStats
	vms = map[string]*vmEntry{
		"sbx_a": {tapName: "pt-a", ip: "10.42.1.1", mac: "02:00:00:00:01:01"},
		"sbx_b": {tapName: "pt-b", ip: "10.42.1.2", mac: "02:00:00:00:01:02"},
		"sbx_c": {tapName: "", ip: "10.42.1.3"}, // booted elsewhere, or no TAP yet
	}
	peerGroups = []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_a", "sbx_b", "sbx_c"}}, {ID: "org_2", Sandboxes: []string{"sbx_c", "sbx_zzz"}}}
	peerStats = peerReconcileStats{GroupsWanted: len(peerGroups)}
	groups := resolvePeerGroups()
	peerStats.GroupsResolved = len(groups)
	got := peerStats
	vms, peerGroups, peerStats = prevVMs, prevGroups, prevStats
	l2Mu.Unlock()

	if got.GroupsWanted != 2 || got.GroupsResolved != 1 {
		t.Fatalf("groups wanted/resolved = %d/%d, want 2/1 (org_2 has one bindable member at most)", got.GroupsWanted, got.GroupsResolved)
	}
	if got.MembersSkipped != 3 {
		t.Fatalf("membersSkipped = %d, want 3 (sbx_c twice — no TAP — and sbx_zzz once — no VM)", got.MembersSkipped)
	}
	if len(groups) != 1 || len(groups[0].Members) != 2 {
		t.Fatalf("resolved group should hold exactly sbx_a and sbx_b: %+v", groups)
	}
}
