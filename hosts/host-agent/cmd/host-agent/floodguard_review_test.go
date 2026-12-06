package main

// Reproductions of the review findings on the flood guard (#4025). Each test
// uses only the guard's entry points, so it ran unchanged against the code
// before the fix and failed there.

import (
	"errors"
	"regexp"
	"strings"
	"testing"
)

// withFloodState sets the guard's in-memory state for one test.
func withFloodState(t *testing.T, l floodLimits) {
	t.Helper()
	flood.Lock()
	saved, savedLoaded, savedHits := flood.limits, flood.loaded, flood.lastHits
	savedPending, savedStatus, savedWhy, savedLogged := flood.removePending, flood.status, flood.pinWhy, flood.pinLogged
	flood.limits, flood.loaded, flood.lastHits = l, true, map[string]uint64{}
	flood.removePending, flood.status, flood.pinWhy, flood.pinLogged = false, floodStatus{}, "", false
	flood.Unlock()
	t.Cleanup(func() {
		flood.Lock()
		flood.limits, flood.loaded, flood.lastHits = saved, savedLoaded, savedHits
		flood.removePending, flood.status, flood.pinWhy, flood.pinLogged = savedPending, savedStatus, savedWhy, savedLogged
		flood.Unlock()
	})
}

// Finding 1: drop mode dropped by source address whether or not anti-spoof
// pins that address to one TAP. Every rule that drops must first prove the
// source is pinned (the @pinned lookup), so an unpinned source is only counted.
func TestReviewFloodDropRequiresPinnedSource(t *testing.T) {
	l := floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, OtherPPS: 1000, Mode: floodModeDrop}
	rules := floodRules(l)
	if len(rules) == 0 {
		t.Fatal("no rules")
	}
	pinnedThenDrop := regexp.MustCompile(` @pinned counter drop$`)
	for _, r := range rules {
		if strings.Contains(r.body, "drop") && !pinnedThenDrop.MatchString(r.body) {
			t.Errorf("rule %s drops without checking the source is pinned to its TAP: %s", r.comment, r.body)
		}
	}
	if !strings.Contains(floodNftScript(l), "add set inet pt_flood pinned ") {
		t.Errorf("the table must declare the pinned set:\n%s", floodNftScript(l))
	}
}

// Finding 2a: IPv4 and IPv6 had separate buckets, so a guest got the limit
// twice over by flooding on both families. Both families of a kind must
// update ONE set.
func TestReviewFloodOneBudgetAcrossFamilies(t *testing.T) {
	rules := floodRules(floodLimits{NewConnPS: 200, SynPS: 300, UDPPPS: 10000, ICMPPPS: 50, OtherPPS: 1000, Mode: floodModeDrop})
	byKind := map[string]map[string]bool{} // rule name without family -> sets
	re := regexp.MustCompile(`^ptf-([a-z]+)[46]-`)
	for _, r := range rules {
		m := re.FindStringSubmatch(r.comment)
		if m == nil {
			t.Fatalf("unexpected comment %q", r.comment)
		}
		if byKind[m[1]] == nil {
			byKind[m[1]] = map[string]bool{}
		}
		byKind[m[1]][r.set] = true
	}
	for kind, sets := range byKind {
		if len(sets) != 1 {
			t.Errorf("%s: IPv4 and IPv6 use different buckets %v; a guest gets the limit once per family", kind, sets)
		}
	}
}

// Finding 2b: an over-limit IPv6 source was logged as "unknown sandbox",
// because the logger mapped addresses through the VM's IPv4 only. A listing
// whose hit came from a guest's IPv6 address must name the sandbox.
func TestReviewFloodLogAttributesIPv6Hits(t *testing.T) {
	withFloodState(t, floodLimits{UDPPPS: 100, Mode: floodModeDrop})
	setVMsByID(t, map[string]*vmEntry{"sbx_v6flood": {tapName: "pt-tap-7", ip: "10.42.0.7"}})
	logs := captureLog(t)
	st, err := parseFloodState([]byte(`{"nftables": [
{"set": {"family": "inet", "name": "hit6", "table": "pt_flood", "type": "ipv6_addr",
  "elem": [{"elem": {"val": "fd11:17ec:184c::a2a:7", "counter": {"packets": 500, "bytes": 1}}}]}}]}`))
	if err != nil {
		t.Fatal(err)
	}
	floodLogHits(st)
	if !strings.Contains(logs(), "sbx_v6flood") {
		t.Fatalf("IPv6 hit not attributed to its sandbox: %q", logs())
	}
}

// Finding 3: with every limit off, a rollback whose table delete failed once
// left the old drop rules in place for good: the self-heal loop returned
// without touching nft while off. It must retry until the table is gone, and
// stop calling nft once it is.
func TestReviewFloodRollbackRetriesUntilGone(t *testing.T) {
	setFloodEnv(t, nil) // every limit off: the rollback
	withFloodState(t, floodLimits{})
	tableThere, deletes := true, 0
	old := meterNft
	meterNft = func(stdin string, args ...string) ([]byte, error) {
		switch strings.Join(args, " ") {
		case "-j list table inet pt_flood":
			if !tableThere {
				return []byte("Error: No such file or directory"), errors.New("exit 1")
			}
			return []byte(floodListing), nil
		case "delete table inet pt_flood":
			deletes++
			if deletes == 1 {
				return []byte("Error: Device or resource busy"), errors.New("exit 1")
			}
			tableThere = false
			return nil, nil
		}
		return nil, nil
	}
	t.Cleanup(func() { meterNft = old })

	floodGuardStart() // the first delete fails
	if !tableThere && deletes == 1 {
		t.Fatal("test setup: the first delete should fail")
	}
	floodGuardReconcile() // must retry
	if tableThere {
		t.Fatalf("stale table still installed after the next reconcile (%d delete attempts)", deletes)
	}
	before := deletes
	calls := 0
	meterNft = func(stdin string, args ...string) ([]byte, error) { calls++; return nil, nil }
	floodGuardReconcile()
	if calls != 0 || deletes != before {
		t.Fatalf("once the table is gone the loop must not call nft again, got %d calls", calls)
	}
}
