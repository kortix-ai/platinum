package main

import (
	"errors"
	"strings"
	"testing"
)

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

// The first nft failure travels in the heartbeat, bounded — the only way to read
// "why did the pair not land" from the control plane.
func TestPeerStatsCarryTheFirstNftFailureBounded(t *testing.T) {
	long := strings.Repeat("x", 500)
	got := boundedErr(errors.New("exit status 1"), []byte(long))
	if len(got) != 240 || !strings.HasPrefix(got, "exit status 1: xxx") {
		t.Fatalf("bounded error = %d chars %q", len(got), got[:40])
	}
	if boundedErr(errors.New("exit status 1"), []byte("Error: Could not process rule: No such file or directory\n")) != "exit status 1: Error: Could not process rule: No such file or directory" {
		t.Fatal("a short nft error is carried verbatim, trimmed")
	}
}
