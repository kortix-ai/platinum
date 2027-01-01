package main

// The control plane knows addresses the host cannot: an ARCHIVED sandbox has no
// stop-meta on disk but resumes onto the address in its memory image. allocIP
// must skip what the control plane reports (network.go cpClaimed), and must
// never fail a create because of it.

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func setCPClaims(t *testing.T, idxs ...int) {
	t.Helper()
	ipMu.Lock()
	cpClaimed = [65536 / 8]byte{}
	for _, i := range idxs {
		cpClaimed[i>>3] |= 1 << (i & 7)
	}
	cpClaimedHash = ""
	ipMu.Unlock()
	t.Cleanup(func() {
		ipMu.Lock()
		cpClaimed = [65536 / 8]byte{}
		cpClaimedHash = ""
		ipMu.Unlock()
	})
}

func TestAllocIPSkipsAnAddressTheControlPlaneClaims(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	setCPClaims(t, claimIdx)
	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatalf("allocIP handed out %s, claimed by an archived sandbox the host cannot see", claimAddr)
	}
}

func TestAllocIPFallsBackWhenTheControlPlaneSetLeavesNothing(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	oldMin, oldMax := ipSliceMin, ipSliceMax
	ipSliceMin, ipSliceMax = claimIdx, claimIdx // a one-address window
	t.Cleanup(func() { ipSliceMin, ipSliceMax = oldMin, oldMax })
	setCPClaims(t, claimIdx)
	if got := allocFrom(t, claimIdx); got != claimIdx {
		t.Fatalf("a create must not fail on a control-plane hint: got %d", got)
	}
}

// A live address is still never handed out, hint or no hint.
func TestControlPlaneFallbackNeverTakesALiveAddress(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	oldMin, oldMax := ipSliceMin, ipSliceMax
	ipSliceMin, ipSliceMax = claimIdx, claimIdx
	t.Cleanup(func() { ipSliceMin, ipSliceMax = oldMin, oldMax })
	setCPClaims(t, claimIdx)
	ipMu.Lock()
	usedIPs[claimIdx] = true
	nextIPNum = claimIdx
	ipMu.Unlock()
	if _, _, _, err := allocIP(); err == nil {
		t.Fatal("allocIP double-allocated a live address")
	}
}

func TestRefreshClaimedIPsInstallsTheSetAndSendsTheHashBack(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	setCPClaims(t)
	bm := make([]byte, 8192)
	bm[claimIdx>>3] |= 1 << (claimIdx & 7)
	var sawHave []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct{ Have string }
		_ = json.NewDecoder(r.Body).Decode(&b)
		sawHave = append(sawHave, b.Have)
		if b.Have == "h1" {
			_ = json.NewEncoder(w).Encode(map[string]any{"v": 1, "hash": "h1", "unchanged": true})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"v": 1, "hash": "h1", "count": 1, "bitmap": base64.StdEncoding.EncodeToString(bm)})
	}))
	defer srv.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = srv.URL, "host_test"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })

	if err := refreshClaimedIPs(); err != nil {
		t.Fatal(err)
	}
	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatal("refreshed set not enforced")
	}
	if err := refreshClaimedIPs(); err != nil { // unchanged: no bitmap, set kept
		t.Fatal(err)
	}
	if len(sawHave) != 2 || sawHave[0] != "" || sawHave[1] != "h1" {
		t.Fatalf("hash round trip: %v", sawHave)
	}
	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatal("an unchanged answer dropped the set")
	}
}

func TestRefreshClaimedIPsKeepsTheLastSetWhenTheControlPlaneFails(t *testing.T) {
	withCleanIPPool(t)
	resetIPState(t)
	setCPClaims(t, claimIdx)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })) // old CP
	defer srv.Close()
	oldURL, oldHost := cpURL, hostID
	cpURL, hostID = srv.URL, "host_test"
	t.Cleanup(func() { cpURL, hostID = oldURL, oldHost })
	if err := refreshClaimedIPs(); err == nil {
		t.Fatal("a 404 must surface as an error for the log")
	}
	if got := allocFrom(t, claimIdx); got == claimIdx {
		t.Fatal("a failed refresh dropped the last known set")
	}
}
