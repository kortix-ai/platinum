package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"testing"
	"time"
)

// With PT_SHAREDFS_KEEP_S set, a client whose last attachment ended stays
// up for the keep, and an attach in that time finds the same process; it is
// stopped once the keep runs out, or earlier when its credential is about to.
// With it unset, the client stops at the first reconcile, as before.
func TestSharedfsKeepHoldsAnIdleClientUntilTheKeepOrItsCredentialRunsOut(t *testing.T) {
	const vol, sbx = "vol_keep", "sbx_KEEP"
	sharedfsLoopRig(t, true, "sleep")
	credExp := time.Now().Add(10 * time.Minute)
	cp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var b struct{ VolumeIds []string }
		json.NewDecoder(r.Body).Decode(&b)
		creds := []map[string]any{}
		for _, v := range b.VolumeIds {
			creds = append(creds, map[string]any{"volumeId": v, "mode": "rw", "token": fakeSharedfsCred("rw", time.Now().Unix(), credExp.Unix(), "n")})
		}
		json.NewEncoder(w).Encode(map[string]any{"credentials": creds})
	}))
	defer cp.Close()
	cpURL = cp.URL
	prevKeep := sharedfsKeep
	t.Cleanup(func() {
		sharedfsKeep = prevKeep
		sharedfsMu.Lock()
		sharedfsIdleSince = map[string]time.Time{}
		sharedfsMu.Unlock()
	})
	attach := func() {
		if err := os.MkdirAll(jailDirFor(sbx), 0o700); err != nil {
			t.Fatal(err)
		}
		volShareSet(sbx, []volShareAtt{{AttachmentID: "vm_1", VolumeID: vol, MountPath: "/drives/me", Kind: sharedfsKind}})
		sharedfsReconcile()
	}
	detach := func() {
		volShareSet(sbx, nil)
		sharedfsReconcile()
	}
	idleFor := func(d time.Duration) {
		sharedfsMu.Lock()
		sharedfsIdleSince[vol] = time.Now().Add(-d)
		sharedfsMu.Unlock()
	}

	// Off: stopped at the first reconcile with no attachment.
	sharedfsKeep = 0
	attach()
	if sharedfsAlive(vol) == 0 {
		t.Fatal("no client for an attached volume")
	}
	detach()
	if pid := sharedfsAlive(vol); pid > 0 {
		t.Fatalf("keep off: the client (pid %d) outlived its last attachment", pid)
	}

	// On: kept, and the next attach finds the same client.
	sharedfsKeep = 5 * time.Minute
	attach()
	pid := sharedfsAlive(vol)
	detach()
	detach()
	if got := sharedfsAlive(vol); got != pid {
		t.Fatalf("keep on: client %d after the last detach, want the same %d still up", got, pid)
	}
	attach()
	if got := sharedfsAlive(vol); got != pid {
		t.Fatalf("an attach inside the keep started client %d, want the kept %d", got, pid)
	}
	sharedfsMu.Lock()
	_, idle := sharedfsIdleSince[vol]
	sharedfsMu.Unlock()
	if idle {
		t.Fatal("an attached volume still counted as idle")
	}

	// The keep runs out.
	detach()
	idleFor(5*time.Minute + time.Second)
	sharedfsReconcile()
	if got := sharedfsAlive(vol); got > 0 {
		t.Fatalf("the client (pid %d) outlived the keep", got)
	}

	// The credential runs out first: stopped inside the keep.
	credExp = time.Now().Add(30 * time.Second)
	attach()
	if sharedfsAlive(vol) == 0 {
		t.Fatal("no client for an attached volume")
	}
	sharedfsRenewCreds([]string{vol}, true)
	detach()
	if got := sharedfsAlive(vol); got > 0 {
		t.Fatalf("the client (pid %d) was kept with %s of credential left", got, time.Until(credExp).Round(time.Second))
	}
}

// A kept client answers the next attach's wait at once: sharedfsReady finds
// it mounted and starts nothing. Logs the cold start beside it.
//
//	SHAREDFS_TEST_BIN=/path/to/sharedfs go test ./cmd/host-agent -run SharedfsKeptClient
func TestSharedfsKeptClientIsReadyAtOnce(t *testing.T) {
	const vol, sbx = "vol_keptready", "sbx_KEPTREADY"
	orig := sharedfsTestRig(t, vol)
	if err := os.MkdirAll(filepath.Dir(sharedfsBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sharedfsBin, orig, 0o755); err != nil {
		t.Fatal(err)
	}
	prevKeep, wasLoaded := sharedfsKeep, volShareLoaded.Swap(true)
	t.Cleanup(func() {
		sharedfsKeep = prevKeep
		volShareLoaded.Store(wasLoaded)
		volShareSet(sbx, nil)
		sharedfsStop(vol)
	})
	if err := os.MkdirAll(jailDirFor(sbx), 0o700); err != nil {
		t.Fatal(err)
	}
	att := []volShareAtt{{AttachmentID: "vm_k", VolumeID: vol, MountPath: "/drives/me", Kind: sharedfsKind}}
	const n = 10
	var cold, warm []time.Duration
	for _, keep := range []time.Duration{0, 5 * time.Minute} {
		sharedfsKeep = keep
		sharedfsStop(vol)
		for i := 0; i < n+1; i++ {
			volShareSet(sbx, att)
			t0 := time.Now()
			if err := sharedfsReady(t.Context(), vol); err != nil {
				t.Fatal(err)
			}
			d := time.Since(t0)
			pid := sharedfsAlive(vol)
			volShareSet(sbx, nil)
			sharedfsReconcile() // the last detach's reconcile
			if keep == 0 {
				cold = append(cold, d)
				continue
			}
			if i > 0 { // the first attach starts the client
				warm = append(warm, d)
			}
			if got := sharedfsAlive(vol); got != pid || !sharedfsMounted(sharedfsRoot(vol)) {
				t.Fatalf("kept: client %d after the detach (mounted %v), want %d", got, sharedfsMounted(sharedfsRoot(vol)), pid)
			}
		}
	}
	p := func(ds []time.Duration) string {
		s := append([]time.Duration(nil), ds...)
		sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
		return fmt.Sprintf("p50 %v max %v (n=%d)", s[len(s)/2].Round(10*time.Microsecond), s[len(s)-1].Round(10*time.Microsecond), len(s))
	}
	t.Logf("attach wait for the client's mount: cold start %s; kept client %s", p(cold), p(warm))
	sort.Slice(warm, func(i, j int) bool { return warm[i] < warm[j] })
	if warm[len(warm)/2] >= 5*time.Millisecond {
		t.Fatalf("a kept client's attach waited %v at p50: it should find the mount at once", warm[len(warm)/2])
	}
}
