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

// The heartbeat carries what the LAST reconciliation did, so a grant in one
// cycle reads as zeros on the next beat. Totals since start must add up across
// cycles while the per-cycle fields keep describing only the last one.
func TestPeerTotalsAccumulateAcrossReconciles(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = bridgeTableJSON      // peer sets present and EMPTY
	r.tables["inet platinum_filter"] = filterTableJSON // so every cycle plans the same pairs again
	l2Mu.Lock()
	prevVMs, prevGroups, prevStats, prevTotals := vms, peerGroups, peerStats, peerTotalsAcc
	vms = map[string]*vmEntry{
		"sbx_a": {tapName: "pt-a", ip: "10.42.1.1", mac: "02:00:00:00:01:01"},
		"sbx_b": {tapName: "pt-b", ip: "10.42.1.2", mac: "02:00:00:00:01:02"},
	}
	peerGroups = []peerGroupWire{{ID: "org_1", Sandboxes: []string{"sbx_a", "sbx_b"}}}
	peerTotalsAcc = peerTotals{}
	l2Mu.Unlock()
	t.Cleanup(func() {
		l2Mu.Lock()
		vms, peerGroups, peerStats, peerTotalsAcc = prevVMs, prevGroups, prevStats, prevTotals
		l2Mu.Unlock()
	})

	reconcilePeerSets()
	first := peerStatsSnapshot()
	reconcilePeerSets()
	second := peerStatsSnapshot()
	if first.PairsAdded != 2 || first.IPsAdded != 2 {
		t.Fatalf("one reconcile of a two-member group must add 2 pairs and 2 ip pairs, got +%d/+%d", first.PairsAdded, first.IPsAdded)
	}
	if second.PairsAdded != 2 {
		t.Fatalf("the per-cycle field must describe only the LAST cycle (2), got %d", second.PairsAdded)
	}
	if second.Totals == nil || second.Totals.Reconciles != 2 || second.Totals.PairsAdded != 4 || second.Totals.IPsAdded != 4 {
		t.Fatalf("totals must accumulate across cycles: want reconciles 2, pairs 4, ips 4; got %+v", second.Totals)
	}
	if first.Totals.PairsAdded != 2 {
		t.Fatalf("a snapshot is a copy: the first snapshot's totals must still read 2, got %d", first.Totals.PairsAdded)
	}
	// A quiet cycle (both sets already hold the pairs) counts as a reconcile and moves no counter.
	r.tables["bridge pt_l2_v1"] = strings.Replace(bridgeTableJSON, `"name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"]}`,
		`"name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"],"elem":[{"concat":["pt-a","pt-b"]},{"concat":["pt-b","pt-a"]}]}`, 1)
	r.tables["inet platinum_filter"] = strings.Replace(filterTableJSON, `"name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}`,
		`"name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"],"elem":[{"concat":["10.42.1.1","10.42.1.2"]},{"concat":["10.42.1.2","10.42.1.1"]}]}`, 1)
	reconcilePeerSets()
	third := peerStatsSnapshot()
	if third.PairsAdded != 0 || third.Totals.Reconciles != 3 || third.Totals.PairsAdded != 4 {
		t.Fatalf("a quiet cycle: per-cycle 0, reconciles 3, totals unchanged at 4; got +%d, %+v", third.PairsAdded, third.Totals)
	}
}

// A cell's delete withdraws its peer elements INLINE (releaseTapBindings), not in a
// reconcile; the totals must count that path too, or pairsDeleted reads 0 for
// the common case — as it did on dev right after the totals shipped.
func TestInlineWithdrawalCountsInTotals(t *testing.T) {
	r := newRecorder()
	r.install(t)
	r.tables["bridge pt_l2_v1"] = strings.Replace(strings.Replace(bridgeTableJSON,
		`"name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[]`,
		`"name":"tap_ip","table":"pt_l2_v1","type":["ifname","ipv4_addr"],"elem":[{"concat":["pt-a","10.42.1.1"]},{"concat":["pt-b","10.42.1.2"]}]`, 1),
		`"name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"]}`,
		`"name":"peer_pairs","table":"pt_l2_v1","type":["ifname","ifname"],"elem":[{"concat":["pt-a","pt-b"]},{"concat":["pt-b","pt-a"]}]}`, 1)
	r.tables["inet platinum_filter"] = strings.Replace(filterTableJSON,
		`"name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"]}`,
		`"name":"peer_ips","table":"platinum_filter","type":["ipv4_addr","ipv4_addr"],"elem":[{"concat":["10.42.1.1","10.42.1.2"]},{"concat":["10.42.1.2","10.42.1.1"]}]}`, 1)
	l2Mu.Lock()
	prev := peerTotalsAcc
	peerTotalsAcc = peerTotals{}
	l2Mu.Unlock()
	t.Cleanup(func() { l2Mu.Lock(); peerTotalsAcc = prev; l2Mu.Unlock() })
	releaseTapBindings("pt-a")
	l2Mu.Lock()
	got := peerTotalsAcc
	l2Mu.Unlock()
	joined := r.everything()
	if strings.Count(joined, "delete element bridge pt_l2_v1 peer_pairs") != 2 || strings.Count(joined, "delete element inet platinum_filter peer_ips") != 2 {
		t.Fatalf("expected 2 pair + 2 ip deletions for pt-a, got %s", joined)
	}
	if got.PairsDeleted != 2 || got.IPsDeleted != 2 || got.Failures != 0 {
		t.Fatalf("inline withdrawal must count into totals: want pairsDeleted 2, ipsDeleted 2, failures 0; got %+v", got)
	}
	// A failed delete counts as a failure, not a deletion: the batch fails, and
	// one element of the one-by-one retry is refused.
	r.deleteBatchErr = errors.New("exit status 1")
	r.nextErr[`delete element bridge pt_l2_v1 peer_pairs { "pt-a" . "pt-b" }`] = errors.New("exit status 1")
	l2Mu.Lock()
	peerTotalsAcc = peerTotals{}
	l2Mu.Unlock()
	releaseTapBindings("pt-a")
	l2Mu.Lock()
	got2 := peerTotalsAcc
	l2Mu.Unlock()
	if got2.Failures != 1 || got2.PairsDeleted != 1 {
		t.Fatalf("one refused pair delete: want failures 1, pairsDeleted 1; got %+v", got2)
	}
}
